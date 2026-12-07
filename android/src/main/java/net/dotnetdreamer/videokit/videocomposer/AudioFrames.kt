package net.dotnetdreamer.videokit.videocomposer

import androidx.media3.common.C
import kotlin.math.max
import kotlin.math.min

/**
 * One file's sound as Media3 decodes it: where each of its codec frames starts, stamped exactly as
 * Media3's extractor stamps it, and how much priming the encoder put in front of the sound. Read
 * before the render by [AudioFramesProbe], for an AAC sound in an MP4 - every phone's camera, an
 * iPhone's, every `.m4a` - and null for anything else, which [cut] then handles as it always was.
 *
 * Both are needed to start a clip's sound on its own first sample, which Media3 1.11.1 does not do
 * for a clip that starts inside its file. Measured on the A13 (2026-12-07), a file cut into four
 * pieces that join where they were cut:
 *
 * - The renderer DROPS every encoded frame stamped before the clip's start
 *   (`ExoAssetLoaderAudioRenderer.shouldDropInputBuffer`), so the clip's sound starts on the first
 *   whole frame at or after it, up to a frame late - and in a sequence the items' samples are laid
 *   end to end by their count, with no timestamp between them (`AudioGraphInput`).
 * - The priming is dropped by the decoder at the top of the file and nowhere else:
 *   `ClippingMediaPeriod` clears the format's encoder delay for any clip that does not start at 0. An
 *   AAC frame stamped `t` holds the sound of `t - priming`, so a clip that starts inside the file
 *   plays the priming's worth EARLY: 21.33 ms for ffmpeg's AAC, 44 ms for Apple's.
 * - The first frame decoded has no frame before it to overlap with, so its sound is garbled.
 *
 * Every piece after the first came out 18.67 ms early - 21.33 ms of priming, less the 2.67 ms the
 * first whole frame at or after the cut lay past it - and opened on a garbled frame. The first piece
 * ran 896 samples short, the priming its top lost and its end never made up, and Media3 filled them
 * with silence: a hole in front of the first cut. [cut] puts every one of those right: the clip is
 * decoded from the START of a whole frame
 * well before its first sample, so nothing is dropped that is wanted and the garbled frame lies in
 * what is thrown away, and then exactly the samples before the clip's first are thrown away by
 * [SkipAudioProcessor] - counted with the priming, which is how far ahead of the sound the frames
 * are stamped.
 */
class AudioFrames(
    /** Every frame's start, ascending, in the microseconds Media3's extractor stamps it with. */
    private val startsUs: LongArray,
    /**
     * The encoder's priming as the file declares it (an MP4 edit list, an iTunes gapless tag) and as
     * Media3 reads it, in microseconds; 0 for a file that declares none, whose frames Media3 then
     * stamps with the sound's own times.
     */
    val primingUs: Long,
) {

    init {
        require(startsUs.isNotEmpty()) { "a sound with no frames" }
        require(primingUs >= 0L) { "negative priming $primingUs" }
    }

    /** How many frames the sound has. */
    val size: Int get() = startsUs.size

    /** Where frame [index] starts. */
    fun startUs(index: Int): Long = startsUs[index]

    /** The last frame starting at or before [timeUs], or -1 when every frame starts after it. */
    fun indexAtOrBefore(timeUs: Long): Int {
        var lo = 0
        var hi = startsUs.size - 1
        var found = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (startsUs[mid] <= timeUs) {
                found = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        return found
    }

    /**
     * Where Media3 is to decode [inUs]..[outUs] of the sound from and to, and how much of what it
     * decodes comes before [inUs].
     *
     * THE TOP of the file, when the clip starts close enough to it that there is no room for the
     * pre-roll in front of it: decoded from 0, where the decoder drops the priming itself, so the
     * item's first sample is the sound's first and [SoundCut.skipUs] is [inUs] itself. Only for a
     * sound whose first frame is stamped 0, which is every sound a phone or ffmpeg writes: one stamped
     * later would be decoded from that frame, and the first item of a sequence is placed by its first
     * frame's stamp where every other is placed by its count - two answers to one question.
     *
     * ANYWHERE ELSE: from the very start of a whole frame at least [PRE_ROLL_US] and
     * [PRE_ROLL_FRAMES] frames before the clip's first sample, which a frame stamped `t` holds at
     * `t + priming`. Started on a frame's own stamp, the renderer drops nothing after it, and the item's
     * first sample is that frame's first; past 0, the decoder drops no priming. So the skip is the
     * distance from that stamp to the clip's first sample, counted in the frames' own terms.
     *
     * The decode runs on [RenderPlan.DECODE_PAST_US] past [outUs] - also counted with the priming -
     * so the item has sound right up to its end, and [ExactLengthAudioProcessor] stops it on the
     * sample; or to the end of the file, when that comes first.
     */
    fun cut(inUs: Long, outUs: Long, sourceEndUs: Long?): SoundCut {
        val toUs = decodeEndUs(outUs + primingUs, sourceEndUs)
        val wantUs = inUs + primingUs
        // The later of the two pre-rolls a frame may start at, as an index: by time, and by frames.
        val byTime = indexAtOrBefore(wantUs - PRE_ROLL_US)
        val byFrames = indexAtOrBefore(wantUs) - PRE_ROLL_FRAMES
        var index = min(byTime, byFrames)
        if (index < 0 || startsUs[index] <= 0L) {
            if (startsUs[0] == 0L) return SoundCut(fromUs = 0L, toUs = toUs, skipUs = inUs)
            // A first frame stamped past 0, or frames stamped before it: the earliest frame past 0.
            index = indexAtOrBefore(0L) + 1
            if (index >= startsUs.size) return SoundCut(fromUs = 0L, toUs = toUs, skipUs = inUs)
        }
        val fromUs = startsUs[index]
        // Never negative: a clip that starts before the sound's first frame starts on that frame,
        // as it did before this existed.
        return SoundCut(fromUs = fromUs, toUs = toUs, skipUs = max(0L, wantUs - fromUs))
    }

    companion object {

        /**
         * How much sound a clip that starts inside its file is decoded ahead of its first sample, at
         * the least. A whole AAC frame is 21 ms at 48 kHz and 46 ms for HE-AAC at 44.1 kHz, and the
         * first one decoded is garbled; three of them and a tenth of a second keep it, and the codec's
         * settling after it, well clear of anything that is played.
         */
        const val PRE_ROLL_US = 100_000L

        /** The same pre-roll as a number of whole frames, for a sound whose frames are long. */
        const val PRE_ROLL_FRAMES = 3

        /**
         * [inUs]..[outUs] of a file as Media3 is to decode it: through [frames] when the pre-flight
         * read them, and otherwise from [inUs] itself, with nothing skipped - the start a clip's sound
         * always had - but decoded past its end like every other sound, so that its length is held
         * on the sample.
         */
        fun cut(inUs: Long, outUs: Long, frames: AudioFrames?, sourceEndUs: Long?): SoundCut =
            frames?.cut(inUs, outUs, sourceEndUs)
                ?: SoundCut(fromUs = inUs, toUs = decodeEndUs(outUs, sourceEndUs), skipUs = 0L)

        /**
         * Where a decode that has to reach [endUs] is told to stop: [RenderPlan.DECODE_PAST_US] past
         * it, or the end of the file when that is no further - which is also the one way the decoder
         * drops the file's own padding there - and the end of the file for one nobody measured.
         */
        fun decodeEndUs(endUs: Long, sourceEndUs: Long?): Long {
            if (sourceEndUs == null || sourceEndUs <= 0L) return C.TIME_END_OF_SOURCE
            val pastUs = endUs + RenderPlan.DECODE_PAST_US
            return if (pastUs >= sourceEndUs) C.TIME_END_OF_SOURCE else pastUs
        }
    }
}

/** What [AudioFrames.cut] hands the builder: a clip's sound as Media3 is to decode it. */
data class SoundCut(
    /** Where the item is clipped to start: 0, the top of the file, or the stamp of a whole frame. */
    val fromUs: Long,
    /** Where it is clipped to end, or [C.TIME_END_OF_SOURCE]. */
    val toUs: Long,
    /** How much of what it decodes, from its first sample, comes before the clip's own first. */
    val skipUs: Long,
)
