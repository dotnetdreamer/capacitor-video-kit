package net.dotnetdreamer.videokit.videocomposer

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.StreamMetadata
import androidx.media3.common.audio.AudioProcessor.UnhandledAudioFormatException
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

/**
 * Throws away the first [skipUs] of an item's sound, to the sample, and hands on the rest as it is.
 *
 * It is how a clip that starts inside its file starts on its own first sample: the item is decoded
 * from a whole codec frame well ahead of that sample, and this drops what comes before it - see
 * [AudioFrames.cut], which works out both. FIRST among the item's processors, so that everything
 * after it - a speed change, the exact length, the gain and its fades - is handed the clip's sound
 * from its first sample, as it would be if Media3 had started there itself.
 *
 * The count is the skip at the item's own sample rate, rounded to the nearest sample, which is the
 * rate the decoder hands over before Media3 converts anything to the mix's.
 *
 * [getDurationAfterProcessorApplied] takes the skip off a duration, so that Media3's idea of how long
 * the item runs is what it really hands on; and a position inside the skip comes out as the item's
 * start, which is where Transformer always flushes it - so the gain after this still counts from the
 * clip's first sample (see [ExactLengthAudioProcessor] for why a position goes through that method).
 */
@OptIn(UnstableApi::class)
class SkipAudioProcessor(
    /** How much of the item's sound, from its first sample, is thrown away. */
    private val skipUs: Long,
) : AudioProcessor {

    init {
        require(skipUs >= 0L) { "negative skip $skipUs" }
    }

    private var pendingFormat = AudioFormat.NOT_SET
    private var format = AudioFormat.NOT_SET

    /** How many sample frames are still to be thrown away. */
    private var framesToSkip = 0L

    private var inputEnded = false
    private var buffer: ByteBuffer = AudioProcessor.EMPTY_BUFFER
    private var outputBuffer: ByteBuffer = AudioProcessor.EMPTY_BUFFER

    /** How many sample frames [durationUs] is at [sampleRate], to the nearest. Public for the tests. */
    fun framesAt(sampleRate: Int, durationUs: Long = skipUs): Long =
        (durationUs.toDouble() * sampleRate / C.MICROS_PER_SECOND).roundToLong()

    override fun getDurationAfterProcessorApplied(durationUs: Long): Long = max(0L, durationUs - skipUs)

    override fun configure(inputAudioFormat: AudioFormat): AudioFormat {
        if (!Util.isEncodingLinearPcm(inputAudioFormat.encoding) || inputAudioFormat.sampleRate <= 0) {
            throw UnhandledAudioFormatException(inputAudioFormat)
        }
        pendingFormat = inputAudioFormat
        return inputAudioFormat
    }

    override fun isActive(): Boolean = pendingFormat != AudioFormat.NOT_SET

    override fun queueInput(inputBuffer: ByteBuffer) {
        val bytesPerFrame = format.bytesPerFrame
        if (framesToSkip > 0L) {
            val frames = inputBuffer.remaining() / bytesPerFrame
            val dropFrames = min(framesToSkip, frames.toLong()).toInt()
            inputBuffer.position(inputBuffer.position() + dropFrames * bytesPerFrame)
            framesToSkip -= dropFrames
        }
        val remaining = inputBuffer.remaining()
        if (remaining <= 0) return
        val out = replaceOutputBuffer(remaining)
        out.put(inputBuffer)
        out.flip()
        outputBuffer = out
    }

    override fun queueEndOfStream() {
        inputEnded = true
    }

    override fun getOutput(): ByteBuffer {
        val out = outputBuffer
        outputBuffer = AudioProcessor.EMPTY_BUFFER
        return out
    }

    override fun isEnded(): Boolean = inputEnded && !outputBuffer.hasRemaining()

    override fun flush(streamMetadata: StreamMetadata) {
        format = pendingFormat
        // Transformer starts an item at its first sample, which is where the skip is counted from. A
        // player that seeks into one flushes at an offset, past some or all of what is skipped.
        val offsetUs = streamMetadata.positionOffsetUs
        val passedUs = if (offsetUs == C.TIME_UNSET || offsetUs <= 0L) 0L else offsetUs
        framesToSkip = if (format == AudioFormat.NOT_SET) 0L else framesAt(format.sampleRate, max(0L, skipUs - passedUs))
        inputEnded = false
        outputBuffer = AudioProcessor.EMPTY_BUFFER
    }

    @Deprecated("Media3 calls flush(StreamMetadata); this is the old overload it forwards from.")
    override fun flush() {
        flush(StreamMetadata.DEFAULT)
    }

    override fun reset() {
        pendingFormat = AudioFormat.NOT_SET
        format = AudioFormat.NOT_SET
        framesToSkip = 0L
        inputEnded = false
        buffer = AudioProcessor.EMPTY_BUFFER
        outputBuffer = AudioProcessor.EMPTY_BUFFER
    }

    private fun replaceOutputBuffer(size: Int): ByteBuffer {
        if (buffer.capacity() < size) {
            buffer = ByteBuffer.allocateDirect(size).order(ByteOrder.nativeOrder())
        } else {
            buffer.clear()
        }
        return buffer
    }
}
