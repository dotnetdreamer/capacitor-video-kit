package net.dotnetdreamer.videokit.videocomposer

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.StreamMetadata
import androidx.media3.common.audio.AudioProcessor.UnhandledAudioFormatException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * The first [SkipAudioProcessor] samples of an item go, to the sample, however the decoder cuts its
 * buffers, and everything after them comes out as it went in. Driven the way
 * `AudioProcessingPipeline` drives a processor: configure, flush, input only once the last output
 * has been read, then the end.
 */
class SkipAudioProcessorTest {

    /** [frames] frames of 16 bit audio in [channels] channels, sample `i` of every channel being `i`. */
    private fun ramp(frames: Int, channels: Int = 1): ByteBuffer {
        val b = ByteBuffer.allocateDirect(frames * channels * 2).order(ByteOrder.nativeOrder())
        for (i in 0 until frames) repeat(channels) { b.putShort((i % 30_000).toShort()) }
        b.flip()
        return b
    }

    private fun run(
        p: SkipAudioProcessor,
        format: AudioFormat,
        input: ByteBuffer,
        chunkFrames: Int,
        metadata: StreamMetadata = StreamMetadata.DEFAULT,
    ): ShortArray {
        p.configure(format)
        p.flush(metadata)
        val chunkBytes = chunkFrames * format.bytesPerFrame
        val out = java.io.ByteArrayOutputStream()
        fun drain() {
            val o = p.getOutput()
            val bytes = ByteArray(o.remaining())
            o.get(bytes)
            out.write(bytes)
        }
        while (input.hasRemaining()) {
            val slice = input.duplicate().order(ByteOrder.nativeOrder())
            slice.limit(minOf(input.limit(), input.position() + chunkBytes))
            val view = ByteBuffer.allocateDirect(slice.remaining()).order(ByteOrder.nativeOrder())
            view.put(slice).flip()
            p.queueInput(view)
            assertFalse("the processor must take the whole buffer", view.hasRemaining())
            input.position(slice.limit())
            drain()
        }
        p.queueEndOfStream()
        drain()
        assertTrue(p.isEnded())
        val bytes = ByteBuffer.wrap(out.toByteArray()).order(ByteOrder.nativeOrder())
        return ShortArray(bytes.remaining() / 2) { bytes.short }
    }

    @Test
    fun `the skip goes to the sample, across the decoder's buffers`() {
        // 104 ms at 48 kHz: the 4992 samples a clip from 1 s of an ffmpeg AAC skips (see AudioFramesTest).
        val out = run(SkipAudioProcessor(104_000L), AudioFormat(48_000, 1, C.ENCODING_PCM_16BIT), ramp(10_240), chunkFrames = 1_024)
        assertEquals(10_240 - 4_992, out.size)
        assertArrayEquals(ShortArray(out.size) { (4_992 + it).toShort() }, out)
    }

    @Test
    fun `a stereo frame goes whole`() {
        val out = run(SkipAudioProcessor(1_000L), AudioFormat(48_000, 2, C.ENCODING_PCM_16BIT), ramp(500, channels = 2), chunkFrames = 7)
        // 1 ms at 48 kHz is 48 frames, both samples of each.
        assertEquals((500 - 48) * 2, out.size)
        assertEquals(48.toShort(), out[0])
        assertEquals(48.toShort(), out[1])
        assertEquals(49.toShort(), out[2])
    }

    @Test
    fun `a skip longer than the item leaves nothing, and ends`() {
        val out = run(SkipAudioProcessor(1_000_000L), AudioFormat(48_000, 1, C.ENCODING_PCM_16BIT), ramp(4_800), chunkFrames = 1_024)
        assertEquals(0, out.size)
    }

    @Test
    fun `the item's length onward is its length less the skip`() {
        val p = SkipAudioProcessor(104_000L)
        assertEquals(1_896_000L, p.getDurationAfterProcessorApplied(2_000_000L))
        assertEquals(0L, p.getDurationAfterProcessorApplied(50_000L))
    }

    @Test
    fun `flushed past part of the skip, only the rest of it is skipped`() {
        val out = run(
            SkipAudioProcessor(104_000L),
            AudioFormat(48_000, 1, C.ENCODING_PCM_16BIT),
            ramp(4_800),
            chunkFrames = 1_024,
            metadata = StreamMetadata.Builder().setPositionOffsetUs(100_000L).build(),
        )
        // 4 ms of it left: 192 samples.
        assertEquals(4_800 - 192, out.size)
        assertEquals(192.toShort(), out.first())
    }

    @Test(expected = UnhandledAudioFormatException::class)
    fun `only pcm is taken`() {
        SkipAudioProcessor(1_000L).configure(AudioFormat(48_000, 1, C.ENCODING_AAC_LC))
    }
}
