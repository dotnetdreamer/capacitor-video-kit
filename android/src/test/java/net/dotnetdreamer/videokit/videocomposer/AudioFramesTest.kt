package net.dotnetdreamer.videokit.videocomposer

import androidx.media3.common.C
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Where a clip's sound is decoded from, and how much of it is thrown away, so that it starts on its
 * own first sample. The numbers are the A13's test files: ffmpeg's AAC at 48 kHz, a frame every 1024
 * samples (21.333 ms) and 1024 samples of priming, which Media3 reads off the MP4's edit list and
 * leaves the frames stamped ahead of the sound by.
 */
class AudioFramesTest {

    /** [count] frames of [samples] each at [rate], stamped as Mp4Extractor stamps them, from [firstUs]. */
    private fun frames(count: Int, primingUs: Long, samples: Long = 1_024L, rate: Long = 48_000L, firstUs: Long = 0L) =
        AudioFrames(LongArray(count) { firstUs + it * samples * 1_000_000L / rate }, primingUs)

    private val aac = frames(469, primingUs = 21_333L)

    @Test
    fun `the frame at or before a time is found by its start`() {
        assertEquals(0, aac.indexAtOrBefore(0L))
        assertEquals(0, aac.indexAtOrBefore(21_332L))
        assertEquals(1, aac.indexAtOrBefore(21_333L))
        assertEquals(43, aac.indexAtOrBefore(921_333L))
        assertEquals(468, aac.indexAtOrBefore(Long.MAX_VALUE))
        assertEquals(-1, aac.indexAtOrBefore(-1L))
    }

    /*
     * 1 s of sound is 1.021 s on the frames. The later of a tenth of a second and three frames before
     * that is the frame at 0.917 s, the 43rd, and 104 ms of what it decodes comes before the clip's
     * first sample: exactly 4992 samples, which the skip throws away.
     */
    @Test
    fun `a clip inside its file is decoded from a whole frame well ahead of it, the rest skipped`() {
        val cut = aac.cut(inUs = 1_000_000L, outUs = 3_000_000L, sourceEndUs = 10_000_000L)
        assertEquals(917_333L, cut.fromUs)
        assertEquals(104_000L, cut.skipUs)
        assertEquals(4_992L, SkipAudioProcessor(cut.skipUs).framesAt(48_000))
        // On past the end by half a second, the priming counted in, for the length to be held there.
        assertEquals(3_000_000L + 21_333L + RenderPlan.DECODE_PAST_US, cut.toUs)
    }

    @Test
    fun `the decode starts at least a tenth of a second and three frames ahead, whichever is further`() {
        for (inMs in listOf(150L, 333L, 1_000L, 1_010L, 1_500L, 7_777L)) {
            val inUs = inMs * 1_000L
            val cut = aac.cut(inUs, inUs + 1_000_000L, 10_000_000L)
            val wantUs = inUs + aac.primingUs
            val index = aac.indexAtOrBefore(cut.fromUs)
            // A frame's own stamp, so the renderer drops nothing after it...
            assertEquals("at $inMs ms", aac.startUs(index), cut.fromUs)
            // ...far enough ahead for the garbled first frame to lie in what is skipped...
            assertTrue("at $inMs ms: ${wantUs - cut.fromUs}", wantUs - cut.fromUs >= AudioFrames.PRE_ROLL_US)
            assertTrue("at $inMs ms", aac.indexAtOrBefore(wantUs) - index >= AudioFrames.PRE_ROLL_FRAMES)
            // ...and no more than three frames past the nearer of the two.
            assertTrue("at $inMs ms", wantUs - cut.fromUs < AudioFrames.PRE_ROLL_US + 3 * 21_334L)
            // The skip lands on the clip's first sample.
            assertEquals("at $inMs ms", wantUs - cut.fromUs, cut.skipUs)
        }
    }

    @Test
    fun `a clip too near the top for the pre-roll is decoded from the top, where the decoder drops the priming`() {
        val cut = aac.cut(inUs = 50_000L, outUs = 2_000_000L, sourceEndUs = 10_000_000L)
        assertEquals(0L, cut.fromUs)
        // The decoder has dropped the priming already, so the skip is the clip's own start.
        assertEquals(50_000L, cut.skipUs)
        assertEquals(0L, aac.cut(0L, 2_000_000L, 10_000_000L).skipUs)
    }

    /*
     * Long frames - HE-AAC at 44.1 kHz is 2048 samples, 46.4 ms - make three frames the longer
     * pre-roll, and a clip has to be further in before it gets one at all.
     */
    @Test
    fun `long frames take three of them as the pre-roll`() {
        val he = frames(300, primingUs = 47_891L, samples = 2_048L, rate = 44_100L)
        val cut = he.cut(inUs = 1_000_000L, outUs = 2_000_000L, sourceEndUs = 13_000_000L)
        val wantUs = 1_000_000L + 47_891L
        assertEquals(3, he.indexAtOrBefore(wantUs) - he.indexAtOrBefore(cut.fromUs))
        assertEquals(wantUs - cut.fromUs, cut.skipUs)
        // 100 ms in is under three of them from the top: decoded from the top.
        assertEquals(0L, he.cut(100_000L, 1_000_000L, 13_000_000L).fromUs)
    }

    @Test
    fun `a sound whose first frame is stamped past 0 is decoded from that frame, never before it`() {
        val late = frames(200, primingUs = 0L, firstUs = 10_000L)
        val near = late.cut(inUs = 30_000L, outUs = 1_000_000L, sourceEndUs = 5_000_000L)
        assertEquals(10_000L, near.fromUs)
        assertEquals(20_000L, near.skipUs)
        // A clip that starts before the first frame starts on it, as it always did.
        val before = late.cut(inUs = 0L, outUs = 1_000_000L, sourceEndUs = 5_000_000L)
        assertEquals(10_000L, before.fromUs)
        assertEquals(0L, before.skipUs)
    }

    @Test
    fun `frames stamped before 0 are never decoded from`() {
        val early = AudioFrames(LongArray(100) { -21_333L + it * 21_333L }, primingUs = 0L)
        val cut = early.cut(inUs = 50_000L, outUs = 1_000_000L, sourceEndUs = 2_000_000L)
        assertEquals(21_333L, cut.fromUs)
        assertEquals(28_667L, cut.skipUs)
    }

    @Test
    fun `a sound nobody read the frames of is decoded from the clip's start, past its end`() {
        val cut = AudioFrames.cut(1_000_000L, 3_000_000L, frames = null, sourceEndUs = 10_000_000L)
        assertEquals(SoundCut(1_000_000L, 3_000_000L + RenderPlan.DECODE_PAST_US, 0L), cut)
    }

    @Test
    fun `a decode that would reach the end of the file runs to it, which drops the file's padding`() {
        assertEquals(C.TIME_END_OF_SOURCE, AudioFrames.decodeEndUs(9_600_000L, 10_000_000L))
        assertEquals(9_400_000L + RenderPlan.DECODE_PAST_US, AudioFrames.decodeEndUs(9_400_000L, 10_000_000L))
        // A file nobody measured is played to its end either way.
        assertEquals(C.TIME_END_OF_SOURCE, AudioFrames.decodeEndUs(1_000_000L, null))
        assertEquals(C.TIME_END_OF_SOURCE, AudioFrames.decodeEndUs(1_000_000L, 0L))
        // The priming counts: frames are stamped that far ahead of the sound they hold.
        assertEquals(C.TIME_END_OF_SOURCE, aac.cut(5_000_000L, 9_480_000L, 10_000_000L).toUs)
    }
}
