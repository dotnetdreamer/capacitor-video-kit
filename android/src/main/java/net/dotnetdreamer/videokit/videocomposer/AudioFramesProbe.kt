package net.dotnetdreamer.videokit.videocomposer

import android.content.Context
import android.net.Uri
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.extractor.DefaultExtractorInput
import androidx.media3.extractor.DiscardingTrackOutput
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.ForwardingTrackOutput
import androidx.media3.extractor.PositionHolder
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.mp4.Mp4Extractor
import androidx.media3.extractor.text.SubtitleParser
import java.io.IOException

/**
 * Reads a file's [AudioFrames] with the very extractor Media3 decodes it through, so that every
 * frame's stamp and the priming are Media3's own numbers rather than another parser's idea of them.
 *
 * Only an MP4 - a phone's recording, an iPhone's `.MOV`, an `.m4a` - and only its first AAC sound,
 * which is what [AudioFrames.cut] was measured against. Anything else answers null, and its clips
 * start their sound as they always did. So does a file this cannot read, which is logged: the render
 * itself decides whether the file can be played.
 *
 * Only the movie's header is read: the extractor asks for the `moov` wherever it is in the file and
 * reports every track's format and its seek map from it, and this stops there, before a single
 * sample. The stamps are then taken whole from the extractor's sample table for the sound
 * (`getSampleTimestampsUs`), the same table it stamps the frames from when Media3 decodes them.
 * Walking them off the seek map instead, a lookup a frame, cost 110-490 ms for a 10-minute file on
 * the A13 (debug build, 2026-12-07).
 */
@OptIn(UnstableApi::class)
internal object AudioFramesProbe {

    private const val TAG = "AudioFrames"

    /** More reads than any header takes; a file that needs them is not one this can help with. */
    private const val MAX_READS = 100_000

    fun read(context: Context, uri: String): AudioFrames? = try {
        readMp4(context, Uri.parse(uri))
    } catch (e: Exception) {
        Log.w(TAG, "could not read the audio frames of $uri: ${e.message}")
        null
    }

    private fun readMp4(context: Context, uri: Uri): AudioFrames? {
        val dataSource = DefaultDataSource.Factory(context).createDataSource()
        val extractor = Mp4Extractor(SubtitleParser.Factory.UNSUPPORTED, 0)
        try {
            var input = open(dataSource, uri, 0L)
            if (!extractor.sniff(input)) return null
            input.resetPeekPosition()
            val output = Tracks()
            extractor.init(output)
            val position = PositionHolder()
            var reads = 0
            while (!output.ready) {
                if (++reads > MAX_READS) return null
                when (extractor.read(input, position)) {
                    Extractor.RESULT_CONTINUE -> Unit
                    Extractor.RESULT_SEEK -> {
                        dataSource.close()
                        input = open(dataSource, uri, position.position)
                    }
                    // The end of the file before its header: nothing Media3 could play either.
                    else -> return null
                }
            }
            val (trackId, format) = output.formats.entries
                .sortedBy { it.key }
                .firstOrNull { it.value.sampleMimeType == MimeTypes.AUDIO_AAC }
                ?.toPair() ?: return null
            // The track's own sample table, which is what Media3 stamps every frame from when it
            // decodes the file: a track's id is its index there. A copy, the extractor's being its own.
            val starts = extractor.getSampleTimestampsUs(trackId).takeIf { it.isNotEmpty() }?.copyOf() ?: return null
            val priming = if (format.encoderDelay > 0 && format.sampleRate > 0) {
                Math.round(format.encoderDelay * C.MICROS_PER_SECOND.toDouble() / format.sampleRate)
            } else {
                0L
            }
            return AudioFrames(starts, priming)
        } finally {
            extractor.release()
            try {
                dataSource.close()
            } catch (_: IOException) {
                // Closing a file read to its header has nothing to lose.
            }
        }
    }

    private fun open(dataSource: DataSource, uri: Uri, position: Long): ExtractorInput {
        val opened = dataSource.open(DataSpec.Builder().setUri(uri).setPosition(position).build())
        val length = if (opened == C.LENGTH_UNSET.toLong()) C.LENGTH_UNSET.toLong() else position + opened
        return DefaultExtractorInput(dataSource, position, length)
    }

    /** Every track's format and the seek map, which is all the header has to give. */
    private class Tracks : ExtractorOutput {
        val formats = HashMap<Int, Format>()
        var seekMap: SeekMap? = null
        private var ended = false

        val ready: Boolean get() = ended && seekMap != null

        override fun track(id: Int, type: Int): TrackOutput = object : ForwardingTrackOutput(DiscardingTrackOutput()) {
            override fun format(format: Format) {
                formats[id] = format
            }
        }

        override fun endTracks() {
            ended = true
        }

        override fun seekMap(seekMap: SeekMap) {
            this.seekMap = seekMap
        }
    }
}
