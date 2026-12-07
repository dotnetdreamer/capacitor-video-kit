package net.dotnetdreamer.videokit.videocomposer

import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.VideoCompositorSettings
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.GainProcessor
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.audio.SpeedProvider
import androidx.media3.common.util.Size
import androidx.media3.effect.Presentation
import androidx.media3.effect.RgbMatrix
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.PI
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * What the plan says and what Media3 is actually handed have to be the same thing.
 *
 * The plan is the only thing the alpha gate is timed off, so a clip handed to Media3 on a coarser
 * grid than the plan works in ends somewhere the gate has not been told about, and the gap behind
 * it shows through. Building the composition on the JVM is enough to pin that: none of the objects
 * this asserts on needs a codec, a surface or a device.
 */
class CompositionBuilderTest {

    private fun clip(
        key: String,
        inMs: Long = 0,
        outMs: Long = 2_000,
        speed: Float = 1f,
        rect: Placement? = null,
    ) = Clip(
        key = key,
        uri = "file:///$key.mp4",
        inMs = inMs,
        outMs = outMs,
        speed = speed,
        volume = 1f,
        muted = false,
        fit = Fit.CONTAIN,
        crop = null,
        rect = rect,
    )

    private fun spec(clips: List<Clip>, tracks: List<Track> = emptyList()) = ComposeSpec(
        jobId = "job",
        batchId = "post",
        clips = clips,
        output = Output(720, 1280, 30, 4_000_000, 128_000),
        filter = emptyList(),
        overlays = emptyList(),
        audio = Audio(false, 1f, null, emptyList()),
        posterAtMs = 0,
        tracks = tracks,
    )

    private fun probe(durationMs: Long) = ProbedInput(durationMs, hasAudio = true, hasVideo = true)

    /**
     * A base that does not land on a whole millisecond - 1000 ms at 3x is 333_333 us - and a layer
     * clip long enough that the planner has to cut it to the room that leaves. The cut lands on
     * 83_333 us of source, which is the only way a clip's out point comes out finer than a
     * millisecond, and a quarter-speed clip multiplies the difference by four on the way out.
     */
    private fun cutLayerPlan(): RenderPlan = RenderPlan.build(
        spec(
            listOf(clip("a", outMs = 1_000, speed = 3f)),
            tracks = listOf(Track("pip", listOf(clip("b", outMs = 2_000, speed = 0.25f)), 0, 1, 1f)),
        ),
        mapOf("file:///a.mp4" to probe(1_000), "file:///b.mp4" to probe(2_000)),
    )

    private fun clippingOf(item: androidx.media3.transformer.EditedMediaItem):
        MediaItem.ClippingConfiguration = item.mediaItem.clippingConfiguration

    /* ------------------------------------------------------------------------------------- */

    /**
     * The device's spec on 2026-10-06: a minute of video with its own sound off, and on a lane the
     * seeded 12 s tone at 2x, played once with a one-second fade out.
     */
    private fun spedSoundPlan(speed: Float = 2f, effect: SoundEffect? = null, varispeed: Boolean = false): RenderPlan {
        val music = Music(
            "file:///m.m4a", 0, 0, 3_600_000, 0.8f, loop = false, fadeInMs = 0, fadeOutMs = 1_000,
            speed = speed, effect = effect, varispeed = varispeed,
        )
        return RenderPlan.build(
            spec(listOf(clip("a", outMs = 60_000))).copy(audio = Audio(true, 1f, null, emptyList(), musicTracks = listOf(listOf(music)))),
            mapOf("file:///a.mp4" to probe(60_000), "file:///m.m4a" to probe(12_000)),
        )
    }

    /*
     * It used to be handed to Media3 with `setSpeed`, as a sped-up clip is, and `EditedMediaItem`
     * refused it at `build()` with an IllegalStateException: the exact length that holds every pass to
     * its piece of the output changes an item's length, and Media3 takes any processor that does for a
     * second speed change. So the speed is the item's first processor instead, a Sonic time-stretch
     * that keeps the pitch, with the exact length and the gain after it, both in output time.
     */
    @Test
    fun `a sped-up sound is stretched by its first processor, ahead of its exact length`() {
        val plan = spedSoundPlan()
        val pass = plan.musicTracks.single().items.single()
        assertEquals(6_000_000L, pass.lengthUs)

        val item = CompositionBuilder.toComposition(plan, emptyList(), null).sequences.last().editedMediaItems.single()
        assertEquals(SpeedProvider.DEFAULT, item.speedProvider)
        val processors = item.effects.audioProcessors
        assertTrue(processors[0] is SonicAudioProcessor)
        // Twelve seconds of file at 2x, as the item reports it onward, and as the exact length holds it.
        assertEquals(6_000_000L, processors[0].getDurationAfterProcessorApplied(12_000_000L))
        val length = processors[1] as ExactLengthAudioProcessor
        assertEquals(6L * 48_000L, length.framesAt(48_000))
        assertTrue(processors[2] is GainProcessor)
    }

    /*
     * An effect treats the sound as it plays and is taken down by the sound's own level and fades:
     * after the stretch, ahead of the exact length and the gain, which see the same samples either way.
     */
    @Test
    fun `a sound's effect comes after its stretch and before its exact length and gain`() {
        val effect = SoundEffect(true, listOf(SoundOp.Lowpass(3_500.0, 0.7071), SoundOp.Gain(-4.0)))
        val plan = spedSoundPlan(effect = effect)
        val item = CompositionBuilder.toComposition(plan, emptyList(), null).sequences.last().editedMediaItems.single()
        val processors = item.effects.audioProcessors
        assertEquals(4, processors.size)
        assertTrue(processors[0] is SonicAudioProcessor)
        assertTrue(processors[1] is SoundEffectProcessor)
        assertTrue(processors[2] is ExactLengthAudioProcessor)
        assertTrue(processors[3] is GainProcessor)
        // An effect changes no length: the item is as long on the output as it was without one.
        assertEquals(6_000_000L, processors[1].getDurationAfterProcessorApplied(6_000_000L))
    }

    @Test
    fun `a sound with no effect has no effect processor`() {
        val item = CompositionBuilder.toComposition(spedSoundPlan(), emptyList(), null).sequences.last().editedMediaItems.single()
        assertTrue(item.effects.audioProcessors.none { it is SoundEffectProcessor })
    }

    @Test
    fun `a sound at 1x has no stretch at all`() {
        val item = CompositionBuilder.toComposition(spedSoundPlan(speed = 1f), emptyList(), null).sequences.last().editedMediaItems.single()
        assertTrue(item.effects.audioProcessors.none { it is SonicAudioProcessor })
        // Nor does one played as a record: at 1x it is the same samples.
        val record = CompositionBuilder.toComposition(spedSoundPlan(speed = 1f, varispeed = true), emptyList(), null).sequences.last().editedMediaItems.single()
        assertTrue(record.effects.audioProcessors.none { it is SonicAudioProcessor })
    }

    /** The processors Media3 is handed for the single pass of [plan]'s sound. */
    private fun soundProcessors(plan: RenderPlan): List<AudioProcessor> =
        CompositionBuilder.toComposition(plan, emptyList(), null).sequences.last().editedMediaItems.single().effects.audioProcessors

    /** Everything [p] makes of [input], mono 16-bit PCM at [rate], as it hands it over. */
    private fun played(p: AudioProcessor, input: FloatArray, rate: Int): FloatArray {
        p.configure(AudioProcessor.AudioFormat(rate, 1, C.ENCODING_PCM_16BIT))
        p.flush(AudioProcessor.StreamMetadata.DEFAULT)
        val pcm = ByteBuffer.allocateDirect(input.size * 2).order(ByteOrder.nativeOrder())
        for (v in input) pcm.putShort((v * 32767f).roundToInt().toShort())
        pcm.flip()
        val out = ArrayList<Float>()
        fun drain() {
            val buffer = p.output
            while (buffer.remaining() >= 2) out += buffer.short / 32768f
        }
        p.queueInput(pcm)
        assertFalse("the processor must take the whole buffer", pcm.hasRemaining())
        drain()
        p.queueEndOfStream()
        repeat(8) { if (!p.isEnded) drain() }
        assertTrue(p.isEnded)
        return out.toFloatArray()
    }

    /** A tone's frequency, from how often it rises through 0 in its middle eight tenths. */
    private fun frequencyOf(samples: FloatArray, rate: Int): Double {
        val from = samples.size / 10
        val to = samples.size - samples.size / 10
        var rises = 0
        for (i in from + 1 until to) if (samples[i - 1] < 0f && samples[i] >= 0f) rises++
        return rises * rate.toDouble() / (to - from)
    }

    /** Half a second of a 1 kHz tone at 48 kHz: the sound both speed tests below put through Sonic. */
    private val kiloHertz = FloatArray(24_000) { (0.5 * sin(2 * PI * 1_000 * it / 48_000)).toFloat() }

    /*
     * Played as a record plays it ([Music.varispeed]): the same processor in the same place, and the
     * same length on the output, but the pitch goes with the speed. Sonic's speed and pitch set alike
     * leave it only its resampler (see `timeStretch` in [CompositionBuilder]), so half speed is twice
     * the samples an octave down.
     */
    @Test
    fun `a varispeed sound is resampled by its first processor, slower and lower together`() {
        val processors = soundProcessors(spedSoundPlan(speed = 0.5f, varispeed = true))
        assertEquals(3, processors.size)
        val sonic = processors[0] as SonicAudioProcessor
        assertTrue(processors[1] is ExactLengthAudioProcessor)
        // Twelve seconds of file at 0.5x is 24 s on the output, as it is for a sound that keeps its pitch.
        assertEquals(24_000_000L, sonic.getDurationAfterProcessorApplied(12_000_000L))
        val out = played(sonic, kiloHertz, 48_000)
        assertEquals(2.0 * kiloHertz.size, out.size.toDouble(), 0.01 * kiloHertz.size)
        assertEquals(500.0, frequencyOf(out, 48_000), 5.0)
    }

    @Test
    fun `a sound that keeps its pitch is stretched instead, as long at the same speed`() {
        val sonic = soundProcessors(spedSoundPlan(speed = 0.5f))[0] as SonicAudioProcessor
        assertEquals(24_000_000L, sonic.getDurationAfterProcessorApplied(12_000_000L))
        val out = played(sonic, kiloHertz, 48_000)
        assertEquals(2.0 * kiloHertz.size, out.size.toDouble(), 0.01 * kiloHertz.size)
        assertEquals(1_000.0, frequencyOf(out, 48_000), 20.0)
    }

    /* ------------------------------------------------------------------------------------- */
    /* Audio effect windows                                                                    */
    /* ------------------------------------------------------------------------------------- */

    private val window = AudioEffectWindow(1_500.0, 1_800.0, 1.0, SoundEffect(false, listOf(SoundOp.Gain(-6.0))))

    /**
     * Two seconds of video and a 1.2 s sound on a lane, with [effects]: the clip's own sound kept when
     * [clipSound], and no lane at all without [lane].
     */
    private fun windowsPlan(effects: List<AudioEffectWindow>, clipSound: Boolean = false, lane: Boolean = true): RenderPlan {
        val sound = Music("file:///m.m4a", 0, 0, 1_200, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val audio = Audio(
            originalMuted = !clipSound,
            originalVolume = 1f,
            music = null,
            voiceover = emptyList(),
            musicTracks = if (lane) listOf(listOf(sound)) else emptyList(),
            effects = effects,
        )
        return RenderPlan.build(
            spec(listOf(clip("a"))).copy(audio = audio),
            mapOf("file:///a.mp4" to probe(2_000), "file:///m.m4a" to probe(1_200)),
        )
    }

    @Test
    fun `a spec with no audio effect windows is built exactly as it was`() {
        val composition = CompositionBuilder.toComposition(windowsPlan(emptyList()), emptyList(), null)
        assertTrue(composition.effects.audioProcessors.isEmpty())
        // The base, then the lane, and nothing else.
        assertEquals(2, composition.sequences.size)
    }

    @Test
    fun `audio effect windows run on the finished mix, in one processor of the composition's`() {
        val plan = windowsPlan(listOf(window), clipSound = true)
        val composition = CompositionBuilder.toComposition(plan, emptyList(), null)
        val processor = composition.effects.audioProcessors.single()
        assertTrue(processor is AudioEffectWindowsProcessor)
        // No item's own processors change: the clip's sound at full volume still has no gain, and
        // no window of its own.
        val sound = composition.sequences[1].editedMediaItems.single().effects.audioProcessors
        assertTrue(sound.none { it is GainProcessor || it is AudioEffectWindowsProcessor })
        // A new one for every composition, as the relaxed retry builds a second.
        assertNotSame(processor, CompositionBuilder.toComposition(plan, emptyList(), null).effects.audioProcessors.single())
    }

    /*
     * Media3 ends the mix where its longest input ends, and a lane that stops at 1.2 s would stop the
     * window at 1.5 s from being heard at all. The web and iOS mix the whole post, so this one is kept
     * running with silence to the end - after the lane, which then still decides the mix's format.
     */
    @Test
    fun `a mix that would stop before the post runs on, silent, to the post's end`() {
        val plan = windowsPlan(listOf(window))
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        assertEquals(3, sequences.size)
        // The base carries no sound of its own, as it never did.
        assertEquals(setOf(C.TRACK_TYPE_VIDEO), sequences[0].trackTypes)
        assertFalse(isGap(sequences[1].editedMediaItems.single()))
        val silence = sequences[2]
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), silence.trackTypes)
        val gap = silence.editedMediaItems.single()
        assertTrue(isGap(gap))
        assertEquals(plan.totalUs, gap.durationUs)
    }

    @Test
    fun `a mix that already runs to the post's end, or has no sound at all, gets no silence`() {
        // The clips' own sound spans the post with the base: the pictures, the sound beside them and
        // the lane, and nothing after them.
        val kept = CompositionBuilder.toComposition(windowsPlan(listOf(window), clipSound = true), emptyList(), null).sequences
        assertEquals(3, kept.size)
        assertEquals(setOf(C.TRACK_TYPE_VIDEO), kept[0].trackTypes)
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), kept[1].trackTypes)
        assertFalse(isGap(kept[2].editedMediaItems.first()))
        // Nothing to hear anywhere: no audio track, as before.
        val silent = CompositionBuilder.toComposition(windowsPlan(listOf(window), lane = false), emptyList(), null).sequences
        assertEquals(1, silent.size)
        // And a lane with no window under it stops where it stops, as it always did.
        assertEquals(2, CompositionBuilder.toComposition(windowsPlan(emptyList()), emptyList(), null).sequences.size)
    }

    @Test
    fun `a clip is handed to media3 at the plan's own microsecond`() {
        val plan = cutLayerPlan()
        val planned = plan.tracks[0].clips[0]
        assertEquals(83_333L, planned.outUs)

        val layerSeq = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0]
        val clipping = clippingOf(layerSeq.editedMediaItems[0])
        // The millisecond setter would floor this to 83_000 and the item would run 1_332 us short
        // of the placement the plan gave it.
        assertEquals(planned.inUs, clipping.startPositionUs)
        assertEquals(planned.outUs, clipping.endPositionUs)
    }

    @Test
    fun `a layer sequence tiles the base exactly, so no gap plays under a visible gate`() {
        val plan = cutLayerPlan()
        val layer = plan.tracks[0]
        val layerSeq = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0]
        // The clip, then the trailing blank that pads the layer to the base's length.
        assertEquals(2, layerSeq.editedMediaItems.size)
        assertTrue(isBlank(layerSeq.editedMediaItems[1]))

        val clipping = clippingOf(layerSeq.editedMediaItems[0])
        // How long Media3 will run this item for: SpeedProviderUtil divides the clipped source by
        // the speed and FLOORS, which is what EditedMediaItem.getPresentationDurationUs reports.
        val itemOutUs = floor((clipping.endPositionUs - clipping.startPositionUs) / 0.25).toLong()
        val blankUs = layerSeq.editedMediaItems[1].durationUs

        // The gate shows the clip for the whole of its placement, so the blank must not start before
        // the placement ends, and the two together must be the base's length and no more.
        assertEquals(layer.placements[0].endUs - layer.placements[0].startUs, itemOutUs)
        assertEquals(plan.totalUs, itemOutUs + blankUs)
        assertEquals(RenderPlan.PlannedTrack.HIDDEN, layer.visibleIndexAt(itemOutUs))
    }

    /*
     * A layer's last frame came through the switch to a trailing Media3 gap as opaque black - one
     * black frame over the whole post at the end of every split, photos and videos alike (Android 17
     * emulator, 2026-10-08) - and the compositor hid that frame. The trailing stretch is a blank of
     * the layer's own size now, which remakes nothing, so the last frame is drawn like every other.
     */
    @Test
    fun `a layer that ends before the post draws its last frame, and is hidden from its end`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 2_000)), tracks = listOf(Track("pip", listOf(clip("b", outMs = 1_000)), 0, 1, 1f))),
            probes("a", "b"),
        )
        val settings = CompositionBuilder.toComposition(plan, emptyList(), null).videoCompositorSettings
        // At 30 fps the layer's frames fall at 0, 33_333 ... 966_667 and its blank opens at 1_000_000.
        assertEquals(1f, settings.getOverlaySettings(0, 933_333L).alphaScale, 0f)
        assertEquals(1f, settings.getOverlaySettings(0, 966_667L).alphaScale, 0f)
        assertEquals(0f, settings.getOverlaySettings(0, 1_000_000L).alphaScale, 0f)
    }

    @Test
    fun `a layer that runs to the post's end keeps its last frame`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 1_000)), tracks = listOf(Track("pip", listOf(clip("b", outMs = 1_000)), 0, 1, 1f))),
            probes("a", "b"),
        )
        val settings = CompositionBuilder.toComposition(plan, emptyList(), null).videoCompositorSettings
        assertEquals(1f, settings.getOverlaySettings(0, 966_667L).alphaScale, 0f)
    }

    /** A layer of its own, whose clip is the only one that long, so the sequences can be told apart. */
    private fun layer(id: String, key: String, outMs: Long, z: Int, rect: Placement? = null) =
        Track(id, listOf(clip(key, outMs = outMs, rect = rect)), 0, z, 1f)

    private fun probes(vararg keys: String) =
        keys.associate { "file:///$it.mp4" to probe(2_000) }

    @Test
    fun `every layer is registered ahead of the base, top one first`() {
        // Media3 blends its compositor's frame list from the END backwards, so sequence i is drawn
        // over sequence i + 1 for as many sequences as there are. Registering the layers in
        // descending z and the base last is therefore the whole of "higher z draws on top", and it
        // is worth pinning with more than two of them, where an ordering mistake has somewhere to
        // hide. The clips are told apart by their length, because a stubbed Uri is null on the JVM.
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    layer("top", "b", 500, z = 3),
                    layer("bottom", "c", 700, z = 1),
                    layer("middle", "d", 900, z = 2),
                ),
            ),
            probes("a", "b", "c", "d"),
        )
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        // Three layers and the base, pictures only; then the sound, the base's first - it sets the
        // mix's format - and each layer's after it, in the same order as their pictures.
        assertEquals(8, sequences.size)
        assertEquals(
            listOf(500_000L, 900_000L, 700_000L, 2_000_000L),
            sequences.take(4).map { clippingOf(it.editedMediaItems[0]).endPositionUs },
        )
        assertTrue(sequences.take(4).all { it.trackTypes == setOf(C.TRACK_TYPE_VIDEO) })
        assertTrue(sequences.drop(4).all { it.trackTypes == setOf(C.TRACK_TYPE_AUDIO) })
        assertEquals(
            listOf(2_000_000L, 500_000L, 900_000L, 700_000L),
            sequences.drop(4).map { lengthUs(it.editedMediaItems[0]) },
        )
    }

    /** How long a sound item is held to on the output, which is its [ExactLengthAudioProcessor]'s span. */
    private fun lengthUs(item: androidx.media3.transformer.EditedMediaItem): Long =
        item.effects.audioProcessors.filterIsInstance<ExactLengthAudioProcessor>().single().framesAt(1_000_000)

    @Test
    fun `every layer sequence is padded to the base's length, however many there are`() {
        // The first sequence registered is Media3's primary input and the composited video ends
        // when the primary's stream does, so whichever layer ends up primary has to run the whole
        // length of the base. That is the padding's job, and it is every layer's padding and not
        // just the first one's.
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    layer("top", "b", 500, z = 3),
                    layer("bottom", "c", 700, z = 1),
                    layer("middle", "d", 900, z = 2),
                ),
            ),
            probes("a", "b", "c", "d"),
        )
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        for (sequence in sequences.take(plan.tracks.size)) {
            val clipping = clippingOf(sequence.editedMediaItems[0])
            val tailUs = sequence.editedMediaItems[1].durationUs
            assertEquals(plan.totalUs, clipping.endPositionUs - clipping.startPositionUs + tailUs)
        }
    }

    @Test
    fun `a layer's turn reaches the compositor as the angle it will be drawn at`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    layer("pip", "b", 2_000, z = 1, rect = Placement(0.5f, 0.5f, 0.4f, 0.4f, 45f)),
                ),
            ),
            probes("a", "b"),
        )
        val settings = CompositionBuilder.toComposition(plan, emptyList(), null).videoCompositorSettings
        // Input 0 is the layer, registered ahead of the base, and its angle is the wire's clockwise
        // 45 negated: Media3 turns an overlay counter-clockwise about +z, as GL does.
        assertEquals(-45f, settings.getOverlaySettings(0, 0L).rotationDegrees, 1e-6f)
        // The base is composited exactly as it arrives, which for a spec with no layers at all is
        // the only thing there is.
        assertEquals(0f, settings.getOverlaySettings(1, 0L).rotationDegrees, 0f)
    }

    /*
     * Media3 1.11.1 remakes a compositor input's texture pool whenever a frame of another size
     * arrives, under the frames the compositor still holds. On the A13 (2026-12-07) a layer whose
     * second clip kept its own, smaller rectangle drew that clip at the first one's size. Every
     * frame of a layer's sequence is one size now: the largest of its clips', the others padded.
     */
    @Test
    fun `a layer whose clips are drawn at two sizes draws every frame at the larger, the smaller padded`() {
        val half = Placement(0f, 0f, 0.5f, 0.5f, null)
        val quarter = Placement(0.5f, 0f, 0.25f, 0.25f, null)
        val track = Track("pip", listOf(clip("b", outMs = 500, rect = half), clip("c", outMs = 500, rect = quarter)), 200, 1, 1f)
        val plan = RenderPlan.build(spec(listOf(clip("a")), tracks = listOf(track)), probes("a", "b", "c"))
        assertEquals(Size(360, 640), CompositionBuilder.layerFrame(plan.tracks[0]))

        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        // Blank, the clip in its half, the clip in its quarter, blank - and never a Media3 gap.
        assertEquals(listOf(true, false, false, true), items.map { isBlank(it) })
        assertTrue(items.none { isGap(it) })
        for (blank in listOf(items[0], items[3])) {
            assertEquals(Size(360, 640), (blank.effects.videoEffects.single() as Presentation).configure(1, 1))
        }
        // The larger clip is drawn into its own rectangle and nothing more...
        assertEquals(Size(360, 640), (items[1].effects.videoEffects.single() as Presentation).configure(1_080, 1_920))
        // ...and the smaller one into its own, then laid in the middle of a frame the larger's size,
        // last of all, so the compositor still places it by its centre.
        val smaller = items[2].effects.videoEffects
        assertEquals(2, smaller.size)
        assertEquals(Size(180, 320), (smaller[0] as Presentation).configure(1_080, 1_920))
        assertEquals(Size(360, 640), (smaller[1] as androidx.media3.effect.MatrixTransformation).configure(180, 320))
    }

    @Test
    fun `a layer of one rectangle is drawn at that rectangle's size, its blanks too, and nothing is padded`() {
        val half = Placement(0f, 0f, 0.5f, 0.5f, null)
        val track = Track("pip", listOf(clip("b", outMs = 500, rect = half), clip("c", outMs = 500, rect = half)), 200, 1, 1f)
        val plan = RenderPlan.build(spec(listOf(clip("a")), tracks = listOf(track)), probes("a", "b", "c"))
        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        for (item in items) assertEquals(1, item.effects.videoEffects.size)
        assertEquals(Size(360, 640), (items[0].effects.videoEffects.single() as Presentation).configure(1, 1))
    }

    /*
     * The stretch of post past the footage was a Media3 gap on the base: an opaque black 16 x 16
     * bitmap, which the compositor had to hide over a canvas and which no compositor at all could.
     */
    @Test
    fun `past its footage the base is a transparent blank at the output's size, composited as it arrives`() {
        val stretched = spec(listOf(clip("a", outMs = 1_500), clip("b"))).copy(durationMs = 5_000, background = floatArrayOf(0.2f, 0.4f, 0.6f))
        val alone = CompositionBuilder.toComposition(RenderPlan.build(stretched, probes("a", "b")), emptyList(), null)
        val base = alone.sequences[0].editedMediaItems
        assertTrue(isBlank(base.last()))
        assertEquals(1_500_000L, base.last().durationUs)
        assertEquals(30, base.last().frameRate)
        assertEquals(Size(720, 1280), (base.last().effects.videoEffects.single() as Presentation).configure(1, 1))
        // Under the compositor too - a layer here - and nothing hides it there any more.
        val layered = stretched.copy(tracks = listOf(layer("pip", "c", 500, z = 1)))
        val composition = CompositionBuilder.toComposition(RenderPlan.build(layered, probes("a", "b", "c")), emptyList(), null)
        assertTrue(isBlank(composition.sequences[1].editedMediaItems.last()))
        assertEquals(1f, composition.videoCompositorSettings.getOverlaySettings(1, 4_000_000L).alphaScale, 0f)
    }

    /* ------------------------------------------------------------------------------------- */
    /* A clip's sound                                                                          */
    /* ------------------------------------------------------------------------------------- */

    /** A 10 s ffmpeg AAC at 48 kHz as the probe reads it: a frame every 1024 samples, 1024 of priming. */
    private val aacFrames = AudioFrames(LongArray(469) { it * 1_024L * 1_000_000L / 48_000L }, primingUs = 21_333L)

    private fun heard(vararg keys: String) =
        keys.associate { "file:///$it.mp4" to probe(10_000).copy(audioFrames = aacFrames) }

    @Test
    fun `a clip's sound starts on its own first sample, decoded from a whole frame ahead of it`() {
        val plan = RenderPlan.build(spec(listOf(clip("a", inMs = 1_000, outMs = 3_000))), heard("a"))
        val sound = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[1].editedMediaItems.single()
        // 1 s of sound is 1.021 s on the frames, the priming ahead of it; a tenth of a second and
        // three frames before that is the frame at 0.917 s, the 43rd, and 104 ms of what it decodes
        // - exactly 4992 samples - comes before the clip's first.
        val clipping = clippingOf(sound)
        assertEquals(917_333L, clipping.startPositionUs)
        assertEquals(3_000_000L + 21_333L + RenderPlan.DECODE_PAST_US, clipping.endPositionUs)
        val processors = sound.effects.audioProcessors
        val skip = processors[0] as SkipAudioProcessor
        assertEquals(4_992L, skip.framesAt(48_000))
        assertEquals(2_000_000L, lengthUs(sound))
        assertEquals(2, processors.size)
    }

    @Test
    fun `a clip near the top of its file is decoded from the top, where the decoder drops the priming`() {
        val plan = RenderPlan.build(spec(listOf(clip("a", inMs = 50, outMs = 2_000))), heard("a"))
        val sound = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[1].editedMediaItems.single()
        assertEquals(0L, clippingOf(sound).startPositionUs)
        // The decoder has already dropped the priming there, so the skip is the clip's start itself.
        assertEquals(2_400L, (sound.effects.audioProcessors[0] as SkipAudioProcessor).framesAt(48_000))
        // And a clip from the very top skips nothing.
        val top = RenderPlan.build(spec(listOf(clip("a", outMs = 2_000))), heard("a"))
        val whole = CompositionBuilder.toComposition(top, emptyList(), null).sequences[1].editedMediaItems.single()
        assertEquals(0L, clippingOf(whole).startPositionUs)
        assertTrue(whole.effects.audioProcessors.none { it is SkipAudioProcessor })
    }

    @Test
    fun `a clip whose frames nobody read starts where it always did, decoded past its end`() {
        val plan = RenderPlan.build(spec(listOf(clip("a", inMs = 1_000, outMs = 3_000))), mapOf("file:///a.mp4" to probe(10_000)))
        val sound = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[1].editedMediaItems.single()
        assertEquals(1_000_000L, clippingOf(sound).startPositionUs)
        assertEquals(3_000_000L + RenderPlan.DECODE_PAST_US, clippingOf(sound).endPositionUs)
        assertTrue(sound.effects.audioProcessors.none { it is SkipAudioProcessor })
    }

    @Test
    fun `a sped clip's sound is skipped, then stretched, then held to its length on the output`() {
        val plan = RenderPlan.build(spec(listOf(clip("a", inMs = 1_000, outMs = 3_000, speed = 2f))), heard("a"))
        val sound = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[1].editedMediaItems.single()
        // Not `setSpeed`, which Media3 refuses beside a processor that changes an item's length.
        assertEquals(SpeedProvider.DEFAULT, sound.speedProvider)
        val processors = sound.effects.audioProcessors
        assertTrue(processors[0] is SkipAudioProcessor)
        assertTrue(processors[1] is SonicAudioProcessor)
        assertEquals(1_000_000L, processors[1].getDurationAfterProcessorApplied(2_000_000L))
        assertTrue(processors[2] is ExactLengthAudioProcessor)
        assertEquals(1_000_000L, lengthUs(sound))
    }

    @Test
    fun `a photo, a muted clip and the stretch past the footage are silence on the base's sound`() {
        val clips = listOf(
            // Unmuted, which the parser never hands over: a picture is silent whatever the wire said.
            clip("p", outMs = 1_000).copy(image = true),
            clip("a", outMs = 1_500),
            clip("m", outMs = 500).copy(muted = true),
            clip("b", outMs = 1_000),
        )
        val plan = RenderPlan.build(spec(clips).copy(durationMs = 5_000), probes("p", "a", "m", "b"))
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        val sound = sequences[1].editedMediaItems
        // A sequence of sound alone opens on a gap for the photo: one that carried the photo's
        // picture as well could not open on it, the export failing on it before a frame was drawn.
        assertEquals(listOf(true, false, true, false, true), sound.map { isGap(it) })
        assertEquals(listOf(1_000_000L, 500_000L, 1_000_000L), sound.filter { isGap(it) }.map { it.durationUs })
        assertEquals(listOf(1_500_000L, 1_000_000L), sound.filterNot { isGap(it) }.map { lengthUs(it) })
        // The pictures carry no sound of their own, the photo's included.
        assertTrue(sequences[0].editedMediaItems.filterNot { isBlank(it) }.all { it.removeAudio })
    }

    @Test
    fun `a voiceover is decoded to the end of its file and held to its length on the output`() {
        val audio = Audio(true, 1f, null, listOf(Voiceover("file:///v.m4a", 500, 1_500, 1f)))
        val plan = RenderPlan.build(spec(listOf(clip("a"))).copy(audio = audio), probes("a") + ("file:///v.m4a" to probe(1_500)))
        val voice = CompositionBuilder.toComposition(plan, emptyList(), null).sequences.last().editedMediaItems
        assertTrue(isGap(voice[0]))
        assertEquals(C.TIME_END_OF_SOURCE, clippingOf(voice[1]).endPositionUs)
        assertEquals(1_500_000L, lengthUs(voice[1]))
    }

    @Test
    fun `a pass of music that starts inside its file is skipped to its first sample first of all`() {
        val music = Music("file:///m.m4a", 0, 2_000, 5_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 3_000))).copy(audio = Audio(true, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(3_000), "file:///m.m4a" to probe(10_000).copy(audioFrames = aacFrames)),
        )
        val pass = CompositionBuilder.toComposition(plan, emptyList(), null).sequences.last().editedMediaItems.single()
        assertEquals(1_920_000L, clippingOf(pass).startPositionUs)
        val processors = pass.effects.audioProcessors
        assertEquals(4_864L, (processors[0] as SkipAudioProcessor).framesAt(48_000))
        assertTrue(processors[1] is ExactLengthAudioProcessor)
    }

    /* ------------------------------------------------------------------------------------- */
    /* Transitions                                                                             */
    /* ------------------------------------------------------------------------------------- */

    /** How Media3 1.11.1 marks a gap item (`EditedMediaItem.GAP_MEDIA_ID`, package-private). */
    private val gapMediaId = "androidx-media3-GapMediaItem"

    private fun isGap(item: androidx.media3.transformer.EditedMediaItem) = item.mediaItem.mediaId == gapMediaId

    /** A stretch of the tails' sequence between two tails (see `CompositionBuilder.blankItem`). */
    private fun isBlank(item: androidx.media3.transformer.EditedMediaItem) =
        item.mediaItem.mediaId == CompositionBuilder.BLANK_MEDIA_ID

    private fun dissolve(from: Clip) = Transition(
        kind = "dissolve",
        from = from,
        mask = null,
        fromTint = null,
        toTint = null,
        curves = TransitionCurves(floatArrayOf(0f, 1f), null, null, null),
    )

    /**
     * Three clips with a transition at each boundary, lowered as the editor sends them: `a` stops
     * at 1.5 s and gives its last half second to `b`, `b` stops at 1.7 s and gives 300 ms to `c`.
     * The windows are 1.5..2.0 s and 3.2..3.5 s of a 5.2 s post.
     */
    private fun twoTransitions(tracks: List<Track> = emptyList()): RenderPlan = RenderPlan.build(
        spec(
            listOf(
                clip("a", outMs = 1_500),
                clip("b", outMs = 1_700).copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000))),
                clip("c", outMs = 2_000).copy(transitionIn = dissolve(clip("b", inMs = 1_700, outMs = 2_000))),
            ),
            tracks = tracks,
        ),
        probes("a", "b", "c", "d"),
    )

    private fun transitionOf(item: androidx.media3.transformer.EditedMediaItem): TransitionEffect? =
        item.effects.videoEffects.lastOrNull() as? TransitionEffect

    @Test
    fun `a spec with no transitions builds exactly the composition it always did`() {
        val plan = RenderPlan.build(spec(listOf(clip("a", outMs = 1_500), clip("b"))), probes("a", "b"))
        val composition = CompositionBuilder.toComposition(plan, emptyList(), null)
        // The pictures on one sequence, with no compositor settings at all and every item with the
        // one geometry effect - the composition Media3 was handed before transitions existed - and
        // the clips' sound on one beside it, each clip held to its length and given nothing else.
        assertEquals(2, composition.sequences.size)
        assertSame(VideoCompositorSettings.DEFAULT, composition.videoCompositorSettings)
        assertTrue(composition.effects.audioProcessors.isEmpty())
        for (item in composition.sequences[0].editedMediaItems) {
            assertEquals(1, item.effects.videoEffects.size)
            assertTrue(item.effects.videoEffects[0] is Presentation)
            assertTrue(item.effects.audioProcessors.isEmpty())
            assertTrue(item.removeAudio)
        }
        for (item in composition.sequences[1].editedMediaItems) {
            assertTrue(item.removeVideo)
            assertTrue(item.effects.audioProcessors.single() is ExactLengthAudioProcessor)
        }
    }

    @Test
    fun `transitions add the tails' pictures right after the base and their sound after the base's, and the base stays primary`() {
        val plan = twoTransitions()
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        assertEquals(4, sequences.size)
        // The first sequence registered is Media3's primary, and with no layers it is still the
        // base: its three clips, trimmed where the lowering left them.
        assertEquals(
            listOf(1_500_000L, 1_700_000L, 2_000_000L),
            sequences[0].editedMediaItems.map { clippingOf(it).endPositionUs },
        )
        // Then the tails' pictures, under it: blank, tail, blank, tail, blank.
        assertEquals(setOf(C.TRACK_TYPE_VIDEO), sequences[1].trackTypes)
        assertEquals(listOf(true, false, true, false, true), sequences[1].editedMediaItems.map { isBlank(it) })
        // Then the base's sound, its three clips end to end, which sets the mix...
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), sequences[2].trackTypes)
        assertEquals(listOf(false, false, false), sequences[2].editedMediaItems.map { isGap(it) })
        // ...and the tails' sound: gap, tail, gap, tail, gap.
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), sequences[3].trackTypes)
        assertEquals(listOf(true, false, true, false, true), sequences[3].editedMediaItems.map { isGap(it) })
    }

    @Test
    fun `the tails' sound opens with a gap and lays each tail where its picture is`() {
        // A picture cannot open a sequence that carries sound: Media3 1.11.1 throws on it unless the
        // sequence is the one whose sound sets the mix (see CompositionBuilder.tailSoundSequence).
        val plan = twoTransitions()
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        val pictures = sequences[1].editedMediaItems.filterNot { isBlank(it) }
        val sound = sequences[3].editedMediaItems
        assertTrue(isGap(sound.first()))
        var cursorUs = 0L
        var tailIndex = 0
        for (item in sound) {
            if (isGap(item)) {
                assertTrue(item.durationUs > 0L)
                cursorUs += item.durationUs
                continue
            }
            val tail = plan.tails[tailIndex]
            assertEquals(tail.itemStartUs, cursorUs)
            // The same clip from the same instant as the picture, decoded to the end of its file -
            // where both tails end, so the decoder drops the file's padding - and held to the
            // picture's length, with no picture of its own.
            assertEquals(clippingOf(pictures[tailIndex]).startPositionUs, clippingOf(item).startPositionUs)
            assertEquals(C.TIME_END_OF_SOURCE, clippingOf(item).endPositionUs)
            assertTrue(item.removeVideo)
            assertFalse(item.removeAudio)
            assertTrue(item.effects.videoEffects.isEmpty())
            cursorUs += lengthUs(item)
            assertEquals(tail.itemEndUs, cursorUs)
            tailIndex++
        }
        assertEquals(plan.tails.size, tailIndex)
        assertEquals(plan.totalUs, cursorUs)
    }

    @Test
    fun `between the tails are blank pictures at the output's size and rate, and never a media3 gap`() {
        // A gap's frames are 16 x 16 and a tail's the output's size, and Media3 1.11.1 remakes a
        // sequence's whole texture pool at every change of size, under frames the compositor still
        // holds - which drew the outgoing side of a transition ahead of its window on the A13.
        val tails = CompositionBuilder.toComposition(twoTransitions(), emptyList(), null).sequences[1]
        assertTrue(tails.editedMediaItems.none { isGap(it) })
        val blanks = tails.editedMediaItems.filter { isBlank(it) }
        assertEquals(3, blanks.size)
        for (blank in blanks) {
            assertEquals(30, blank.frameRate)
            val geometry = blank.effects.videoEffects.single() as Presentation
            assertEquals(Size(720, 1280), geometry.configure(1, 1))
            assertTrue(blank.effects.audioProcessors.isEmpty())
        }
    }

    @Test
    fun `the tails sequence tiles the output exactly, each tail on its window`() {
        val plan = twoTransitions()
        val tails = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[1]
        var cursorUs = 0L
        var tailIndex = 0
        for (item in tails.editedMediaItems) {
            if (isBlank(item)) {
                assertTrue(item.durationUs > 0L)
                cursorUs += item.durationUs
                continue
            }
            val tail = plan.tails[tailIndex++]
            // Each tail starts exactly where its lead opens and runs to exactly where its window
            // closes, so no blank frame ever stands where the gate says a tail is.
            assertEquals(tail.itemStartUs, cursorUs)
            assertEquals(tail.startUs - 100_000L, cursorUs)
            val clipping = clippingOf(item)
            assertEquals(tail.clip.inUs, clipping.startPositionUs)
            assertEquals(tail.clip.outUs, clipping.endPositionUs)
            val itemOutUs = floor((clipping.endPositionUs - clipping.startPositionUs) / 1.0).toLong()
            assertEquals(tail.leadUs + tail.durUs, itemOutUs)
            cursorUs += itemOutUs
            assertEquals(tail.endUs, cursorUs)
        }
        assertEquals(plan.tails.size, tailIndex)
        assertEquals(plan.totalUs, cursorUs)
    }

    @Test
    fun `windows that meet still tile the output, the earlier item stopping where the next lead starts`() {
        // `b` is all transition, so the second tail borrows the last 50 ms of the first one's item
        // for its lead: tail, tail, back to back, with no blank between them for a hidden frame to
        // stand in, and each item exactly as long as Media3 will measure it.
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", outMs = 1_000),
                    clip("b", outMs = 500).copy(transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_500))),
                    clip("c").copy(transitionIn = dissolve(clip("b", inMs = 500, outMs = 1_000))),
                ),
            ),
            probes("a", "b", "c"),
        )
        val tails = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[1]
        assertEquals(listOf(true, false, false, true), tails.editedMediaItems.map { isBlank(it) })
        var cursorUs = 0L
        var tailIndex = 0
        for (item in tails.editedMediaItems) {
            if (isBlank(item)) {
                cursorUs += item.durationUs
                continue
            }
            val tail = plan.tails[tailIndex++]
            assertEquals(tail.itemStartUs, cursorUs)
            val clipping = clippingOf(item)
            cursorUs += clipping.endPositionUs - clipping.startPositionUs
            assertEquals(tail.itemEndUs, cursorUs)
            // Both sides still read the whole window: only the item was cut.
            assertEquals(tail.durUs, transitionOf(item)!!.durUs)
        }
        assertEquals(1_450_000L, plan.tails[0].itemEndUs)
        assertEquals(plan.totalUs, cursorUs)
    }

    @Test
    fun `the tails are drawn only while a tail is playing, and hidden over every blank`() {
        val settings = CompositionBuilder.toComposition(twoTransitions(), emptyList(), null).videoCompositorSettings
        // Input 0 is the base, composited as it arrives; input 1 is the tails, whose items run
        // 1.4..2.0 s and 3.1..3.5 s - each window with its tenth of a second of lead.
        assertEquals(1f, settings.getOverlaySettings(0, 1_750_000L).alphaScale, 0f)
        assertEquals(0f, settings.getOverlaySettings(1, 0L).alphaScale, 0f)
        assertEquals(0f, settings.getOverlaySettings(1, 1_399_999L).alphaScale, 0f)
        assertEquals(1f, settings.getOverlaySettings(1, 1_400_000L).alphaScale, 0f)
        assertEquals(1f, settings.getOverlaySettings(1, 1_999_999L).alphaScale, 0f)
        assertEquals(0f, settings.getOverlaySettings(1, 2_000_000L).alphaScale, 0f)
        assertEquals(1f, settings.getOverlaySettings(1, 3_300_000L).alphaScale, 0f)
        assertEquals(0f, settings.getOverlaySettings(1, 3_500_000L).alphaScale, 0f)
        // Full frame, where it is: the tail's own look already moved it.
        assertEquals(0f, settings.getOverlaySettings(1, 1_750_000L).rotationDegrees, 0f)
    }

    @Test
    fun `with layers the tails sit after the base, under it, and the top layer stays primary`() {
        val plan = twoTransitions(tracks = listOf(layer("pip", "d", 900, z = 1)))
        val composition = CompositionBuilder.toComposition(plan, emptyList(), null)
        // The layer, the base and the tails' pictures; then the base's sound, the tails' and the layer's.
        assertEquals(6, composition.sequences.size)
        assertEquals(900_000L, clippingOf(composition.sequences[0].editedMediaItems[0]).endPositionUs)
        assertEquals(1_500_000L, clippingOf(composition.sequences[1].editedMediaItems[0]).endPositionUs)
        assertTrue(isBlank(composition.sequences[2].editedMediaItems[0]))
        assertTrue(composition.sequences.drop(3).all { it.trackTypes == setOf(C.TRACK_TYPE_AUDIO) })
        assertEquals(1_500_000L, lengthUs(composition.sequences[3].editedMediaItems[0]))
        assertTrue(isGap(composition.sequences[4].editedMediaItems[0]))
        assertEquals(900_000L, lengthUs(composition.sequences[5].editedMediaItems[0]))
        val settings = composition.videoCompositorSettings
        // The layer keeps its gate, the base its full frame, and the tails theirs.
        assertEquals(0f, settings.getOverlaySettings(0, 1_000_000L).alphaScale, 0f)
        assertEquals(1f, settings.getOverlaySettings(1, 1_000_000L).alphaScale, 0f)
        assertEquals(0f, settings.getOverlaySettings(2, 1_000_000L).alphaScale, 0f)
        assertEquals(1f, settings.getOverlaySettings(2, 1_600_000L).alphaScale, 0f)
    }

    @Test
    fun `only the incoming clips and the tails carry a side, and both hear the window`() {
        val plan = twoTransitions()
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        val base = sequences[0].editedMediaItems

        // The first clip is untouched: one geometry effect, no processor.
        assertEquals(null, transitionOf(base[0]))
        assertEquals(1, base[0].effects.videoEffects.size)
        assertTrue(base[0].effects.audioProcessors.isEmpty())

        // Each incoming clip draws the incoming side over its window, AFTER its geometry...
        for ((index, item) in base.withIndex().drop(1)) {
            val side = transitionOf(item)!!
            val tail = plan.tails.first { it.index == index }
            assertEquals(TransitionRole.TO, side.role)
            assertEquals(tail.startUs, side.startUs)
            assertEquals(tail.durUs, side.durUs)
            assertTrue(item.effects.videoEffects[0] is Presentation)
            assertTrue(item.effects.audioProcessors.isEmpty())
        }
        // ...and fades its sound in over the same window, which is why a full-volume clip gets a
        // gain after its length; the first clip's sound is held to its length and nothing more.
        val baseSound = sequences[2].editedMediaItems
        assertTrue(baseSound[0].effects.audioProcessors.single() is ExactLengthAudioProcessor)
        for (item in baseSound.drop(1)) {
            assertTrue(item.effects.audioProcessors[0] is ExactLengthAudioProcessor)
            assertTrue(item.effects.audioProcessors[1] is GainProcessor)
        }

        // Each tail draws the outgoing side, with no sound...
        val tailItems = sequences[1].editedMediaItems.filterNot { isBlank(it) }
        for ((i, item) in tailItems.withIndex()) {
            val side = transitionOf(item)!!
            assertEquals(TransitionRole.FROM, side.role)
            assertEquals(plan.tails[i].startUs, side.startUs)
            assertEquals(plan.tails[i].durUs, side.durUs)
            assertTrue(item.removeAudio)
            assertTrue(item.effects.audioProcessors.isEmpty())
        }
        // ...and its sound, beside it, fades out.
        val soundItems = sequences[3].editedMediaItems.filterNot { isGap(it) }
        assertEquals(tailItems.size, soundItems.size)
        for (item in soundItems) {
            assertTrue(item.effects.audioProcessors[0] is ExactLengthAudioProcessor)
            assertTrue(item.effects.audioProcessors[1] is GainProcessor)
        }
    }

    @Test
    fun `tails with no sound get no sequence for it`() {
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", outMs = 1_500),
                    clip("b").copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000).copy(muted = true))),
                ),
            ),
            probes("a", "b"),
        )
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        // The base's pictures, the tails' and the base's sound, and no sequence for a sound nobody
        // hears.
        assertEquals(3, sequences.size)
        assertEquals(setOf(C.TRACK_TYPE_VIDEO), sequences[1].trackTypes)
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), sequences[2].trackTypes)
        assertFalse(sequences[2].editedMediaItems.any { isGap(it) })
        val loud = CompositionBuilder.toComposition(twoTransitions(), emptyList(), null).sequences
        assertEquals(setOf(C.TRACK_TYPE_VIDEO), loud[1].trackTypes)
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), loud[2].trackTypes)
        assertEquals(setOf(C.TRACK_TYPE_AUDIO), loud[3].trackTypes)
    }

    @Test
    fun `a silent tail among loud ones is silence on the tails' sound, like the stretches beside it`() {
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", outMs = 1_500),
                    clip("b", outMs = 1_700).copy(
                        transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000).copy(muted = true)),
                    ),
                    clip("c", outMs = 2_000).copy(transitionIn = dissolve(clip("b", inMs = 1_700, outMs = 2_000))),
                ),
            ),
            probes("a", "b", "c"),
        )
        val sound = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[3].editedMediaItems
        // One gap runs on through the first tail, then the second tail plays, then the padding.
        assertEquals(listOf(true, false, true), sound.map { isGap(it) })
        assertEquals(plan.tails[1].itemStartUs, sound[0].durationUs)
        assertEquals(plan.totalUs - plan.tails[1].itemEndUs, sound[2].durationUs)
    }

    @Test
    fun `a base clip carries the trim the plan worked out, not the one the manifest asked for`() {
        // The manifest's out point is past the real file, so the plan clamps it to the probe; the
        // item has to follow the plan rather than the manifest.
        val plan = RenderPlan.build(
            spec(listOf(clip("a", inMs = 250, outMs = 5_000))),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        val baseSeq = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0]
        val clipping = clippingOf(baseSeq.editedMediaItems[0])
        assertEquals(250_000L, clipping.startPositionUs)
        assertEquals(2_000_000L, clipping.endPositionUs)
    }

    /* ------------------------------------------------------------------------------------- */
    /* Shared effects and the progress tap                                                     */
    /* ------------------------------------------------------------------------------------- */

    private fun graded(clips: List<Clip>, tracks: List<Track> = emptyList()) = spec(clips, tracks).copy(
        filter = listOf(FilterOp.Sepia(0.5f)),
    )

    @Test
    fun `plain clips on one sequence hand media3 the same effects, so it keeps its chain`() {
        // Media3 rebuilds a sequence's whole chain - overlays included - at any item whose effect
        // list does not EQUAL the running one, and effects compare by identity.
        val plan = RenderPlan.build(graded(listOf(clip("a"), clip("b"), clip("c"))), probes("a", "b", "c"))
        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        assertEquals(2, items[0].effects.videoEffects.size)
        assertTrue(items[0].effects.videoEffects[0] is ColorMatrixEffect)
        assertTrue(items[0].effects.videoEffects[1] is Presentation)
        for (item in items.drop(1)) {
            assertEquals(items[0].effects.videoEffects, item.effects.videoEffects)
        }
    }

    @Test
    fun `a clip with another fit gets a presentation of its own`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a"), clip("b").copy(fit = Fit.COVER), clip("c"))),
            probes("a", "b", "c"),
        )
        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        assertNotSame(items[0].effects.videoEffects[0], items[1].effects.videoEffects[0])
        assertSame(items[0].effects.videoEffects[0], items[2].effects.videoEffects[0])
    }

    @Test
    fun `a presentation is never shared between sequences, nor with the composition`() {
        // Every sequence under a compositor has its own frame processor, configuring its own
        // Presentation for its own inputs. The grade holds nothing but its matrix and is shared.
        val plan = RenderPlan.build(
            graded(
                listOf(clip("a"), clip("b")),
                tracks = listOf(Track("pip", listOf(clip("c"), clip("d")), 0, 1, 1f)),
            ),
            probes("a", "b", "c", "d"),
        )
        val composition = CompositionBuilder.toComposition(plan, emptyList(), AtomicLong())
        val layer = composition.sequences[0].editedMediaItems.filter { it.effects.videoEffects.isNotEmpty() }
        val base = composition.sequences[1].editedMediaItems
        val layerGeometry = layer.map { it.effects.videoEffects[1] }.toSet()
        val baseGeometry = base.map { it.effects.videoEffects[1] }.toSet()
        assertTrue(layerGeometry.none { it in baseGeometry })
        val compositionPresentation = composition.effects.videoEffects[0]
        assertTrue(compositionPresentation is Presentation)
        assertFalse(compositionPresentation in layerGeometry || compositionPresentation in baseGeometry)
        assertSame(layer[0].effects.videoEffects[0], base[0].effects.videoEffects[0])
    }

    @Test
    fun `the progress tap is an rgb matrix after the composition's presentation`() {
        val plan = RenderPlan.build(spec(listOf(clip("a"))), probes("a"))
        val effects = CompositionBuilder.toComposition(plan, emptyList(), AtomicLong()).effects.videoEffects
        assertEquals(2, effects.size)
        assertTrue(effects[0] is Presentation)
        assertTrue(effects[1] is ProgressTap)
        assertTrue(effects[1] is RgbMatrix)
        assertFalse((effects[1] as ProgressTap).isNoOp(720, 1280))
    }

    /* ------------------------------------------------------------------------------------- */
    /* Slow motion                                                                             */
    /* ------------------------------------------------------------------------------------- */

    private fun slowMotionOf(item: androidx.media3.transformer.EditedMediaItem): SlowMotionEffect? =
        item.effects.videoEffects.filterIsInstance<SlowMotionEffect>().singleOrNull()

    @Test
    fun `a slowed clip synthesises its frames between the grade and the geometry, over its own piece`() {
        val plan = RenderPlan.build(
            graded(
                listOf(
                    clip("a", outMs = 1_000),
                    clip("b", outMs = 1_000, speed = 0.5f),
                    clip("c", outMs = 1_000, speed = 2f),
                    clip("d", outMs = 900, speed = 0.25f),
                ),
            ),
            probes("a", "b", "c", "d"),
        )
        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        for (i in listOf(1, 3)) {
            val effects = items[i].effects.videoEffects
            assertEquals(3, effects.size)
            assertTrue(effects[0] is ColorMatrixEffect)
            val slow = effects[1] as SlowMotionEffect
            assertTrue(effects[2] is Presentation)
            // Its window is the plan's placement of the clip, to the microsecond, at the post's rate.
            assertEquals(plan.prefixOutUs[i], slow.windowStartUs)
            assertEquals(plan.prefixOutUs[i] + plan.clips[i].outDurUs, slow.windowEndUs)
            assertEquals(30, slow.fps)
        }
        assertEquals(1_000_000L, slowMotionOf(items[1])!!.windowStartUs)
        assertEquals(3_000_000L, slowMotionOf(items[1])!!.windowEndUs)
        assertEquals(3_500_000L, slowMotionOf(items[3])!!.windowStartUs)
        assertEquals(7_100_000L, slowMotionOf(items[3])!!.windowEndUs)
        // One effect per item: its window is its own.
        assertNotSame(slowMotionOf(items[1]), slowMotionOf(items[3]))
    }

    @Test
    fun `a clip at 1x or faster, and a picture, keep exactly the chain they always had`() {
        val plan = RenderPlan.build(
            graded(
                listOf(
                    clip("a", outMs = 1_000),
                    clip("b", outMs = 1_000, speed = 2f),
                    clip("p", outMs = 1_000).copy(image = true),
                    clip("c", outMs = 1_000, speed = 4f),
                ),
            ),
            probes("a", "b", "p", "c"),
        )
        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        for (item in items) {
            assertEquals(null, slowMotionOf(item))
            assertEquals(2, item.effects.videoEffects.size)
            // The decimator is every clip's still, slowed or not.
            assertEquals(30, item.frameRate)
        }
        // The same instances, so Media3 still keeps one chain across all of them.
        assertEquals(items[0].effects.videoEffects, items[1].effects.videoEffects)
        assertEquals(items[0].effects.videoEffects, items[3].effects.videoEffects)
    }

    @Test
    fun `a slowed clip keeps the decimator, which runs ahead of every effect`() {
        val plan = RenderPlan.build(spec(listOf(clip("a", speed = 0.25f))), probes("a"))
        val item = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems[0]
        assertEquals(30, item.frameRate)
        assertTrue(item.effects.videoEffects[0] is SlowMotionEffect)
        assertTrue(item.effects.videoEffects[1] is Presentation)
    }

    @Test
    fun `a slowed layer clip fills its placement, the blanks around it untouched`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 2_000)),
                tracks = listOf(Track("pip", listOf(clip("b", outMs = 300, speed = 0.5f)), 400, 1, 1f)),
            ),
            probes("a", "b"),
        )
        val layer = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        // Blank, clip, blank.
        assertEquals(listOf(true, false, true), layer.map { isBlank(it) })
        val slow = slowMotionOf(layer[1])!!
        val placement = plan.tracks[0].placements[0]
        assertEquals(placement.startUs, slow.windowStartUs)
        assertEquals(placement.endUs, slow.windowEndUs)
        assertEquals(400_000L, slow.windowStartUs)
        assertEquals(1_000_000L, slow.windowEndUs)
        assertEquals(null, slowMotionOf(layer[0]))
        assertEquals(null, slowMotionOf(layer[2]))
    }

    @Test
    fun `a slowed outgoing clip is synthesised on its tail too, over the tail's item`() {
        // `a` at half speed hands its last half second of footage - a whole second of output - to
        // the transition into `b`; the tail item runs its lead and its window at that speed.
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", outMs = 1_000, speed = 0.5f),
                    clip("b", outMs = 2_000).copy(
                        transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_250, speed = 0.5f)),
                    ),
                ),
            ),
            probes("a", "b"),
        )
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        val tail = plan.tails.single()
        val tailItem = sequences[1].editedMediaItems.single { !isBlank(it) }
        val slow = slowMotionOf(tailItem)!!
        assertEquals(tail.itemStartUs, slow.windowStartUs)
        assertEquals(tail.itemEndUs, slow.windowEndUs)
        // Before the geometry, which comes before the side: the side is read at every instant.
        val effects = tailItem.effects.videoEffects
        assertTrue(effects.indexOf(slow) < effects.indexOfFirst { it is Presentation })
        assertTrue(effects.last() is TransitionEffect)
        // The base's own slowed clip has its own, and the incoming clip at 1x has none.
        assertEquals(0L, slowMotionOf(sequences[0].editedMediaItems[0])!!.windowStartUs)
        assertEquals(null, slowMotionOf(sequences[0].editedMediaItems[1]))
    }

    /*
     * A looping sound's passes, as Media3 is handed them. Clipped at 12.000 s, each pass of the 12 s
     * AAC test tone lost its last frame to the file's priming and played 18.5 ms of silence at every
     * seam on a phone; unclipped at the end, the decoder drops the priming and the padding itself, and
     * the length processor holds the pass to its piece of the timeline on the sample.
     */
    @Test
    fun `a looping sound's passes run to the end of the file and are held to their length`() {
        val music = Music("file:///m.m4a", 2_000, 0, 3_600_000, 0.8f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 30_000))).copy(audio = Audio(true, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(30_000), "file:///m.m4a" to probe(12_000)),
        )
        val sequence = CompositionBuilder.toComposition(plan, emptyList(), null).sequences.last()
        // The leading gap, two whole passes and the four seconds the video leaves the third.
        assertEquals(4, sequence.editedMediaItems.size)
        assertTrue(isGap(sequence.editedMediaItems[0]))
        val passes = sequence.editedMediaItems.drop(1)
        assertEquals(C.TIME_END_OF_SOURCE, clippingOf(passes[0]).endPositionUs)
        assertEquals(C.TIME_END_OF_SOURCE, clippingOf(passes[1]).endPositionUs)
        assertEquals(4_000_000L + RenderPlan.DECODE_PAST_US, clippingOf(passes[2]).endPositionUs)
        assertTrue(passes.all { clippingOf(it).startPositionUs == 0L })

        // Held to their lengths, FIRST, so the gain after it counts the samples that play...
        val lengths = passes.map { it.effects.audioProcessors[0] as ExactLengthAudioProcessor }
        // Decoded past their ends, they come back to their lengths - and the start of each is still
        // its start for the gain after it, which is handed positions through this (see the
        // processor's own tests: a start mapped to the end once silenced every fade).
        assertEquals(listOf(12_000_000L, 12_000_000L, 4_000_000L), lengths.map { it.getDurationAfterProcessorApplied(12_500_000L) })
        assertTrue(lengths.all { it.getDurationAfterProcessorApplied(0L) == 0L })
        assertTrue(passes.all { it.effects.audioProcessors[1] is GainProcessor })
        // ...and end to end on the sample from the gap on: 2 s, 14 s, 26 s and 30 s at 44.1 kHz.
        val gapSamples = 88_200L
        assertEquals(listOf(529_200L, 529_200L, 176_400L), lengths.map { it.framesAt(44_100) })
        assertEquals(30L * 44_100L, gapSamples + lengths.sumOf { it.framesAt(44_100) })
    }

    @Test
    fun `each extra music clip becomes a concurrently mixed audio sequence`() {
        val one = Music("file:///one.m4a", 0, 0, 1_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val two = Music("file:///two.m4a", 500, 0, 1_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val audio = Audio(true, 1f, null, emptyList(), musicTracks = listOf(listOf(one), listOf(two)))
        val plan = RenderPlan.build(spec(listOf(clip("a", outMs = 2_000))).copy(audio = audio), emptyMap())
        val sequences = CompositionBuilder.toComposition(plan, emptyList(), null).sequences
        assertEquals(3, sequences.size)
        assertEquals(0L, sequences[1].editedMediaItems[0].mediaItem.clippingConfiguration.startPositionUs)
        assertTrue(isGap(sequences[2].editedMediaItems[0]))
        assertEquals(500_000L, plan.musicTracks[1].leadGapUs)
    }

    @Test
    fun `the progress tap publishes the frame's time and leaves the colour alone`() {
        val tap = AtomicLong(-1L)
        val matrix = ProgressTap(tap).getMatrix(1_234_567L, /* useHdr= */ false)
        assertEquals(1_234_567L, tap.get())
        assertArrayEquals(
            floatArrayOf(1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f),
            matrix,
            0f,
        )
    }

    /* ------------------------------------------------------------------------------------- */
    /* Focus                                                                                   */
    /* ------------------------------------------------------------------------------------- */

    private val trackUri = "file:///cache/subject-tracks/a.vkst"

    /** A one-frame track whose every cell is subject 1, as the pre-flight would have read it. */
    private val subjectTrack: SubjectTrack = SubjectTracks.parse(
        SubjectTracks.encode(
            SubjectTrackContent(4, 2, listOf(0L), listOf(ByteArray(8) { 1 }), SubjectTrackMeta("mlkit", MediaLabels.Kind.VIDEO, 2_000, 10.0, emptyList())),
        ),
    )

    private val subjectTracks = mapOf(trackUri to subjectTrack)

    private fun focus() = Focus(trackUri, listOf(0.0), listOf(FocusSubject(1, listOf(1.0))), blur = 0.015f)

    private fun focusOf(item: androidx.media3.transformer.EditedMediaItem): FocusEffect? =
        item.effects.videoEffects.firstOrNull() as? FocusEffect

    @Test
    fun `a focused clip is focused first of all, ahead of the grade, and nobody else is`() {
        val plan = RenderPlan.build(graded(listOf(clip("a"), clip("b").copy(focus = focus()), clip("c"))), probes("a", "b", "c"))
        val items = CompositionBuilder.toComposition(plan, emptyList(), null, subjectTracks).sequences[0].editedMediaItems
        val effects = items[1].effects.videoEffects
        assertEquals(3, effects.size)
        val focused = effects[0] as FocusEffect
        assertTrue(effects[1] is ColorMatrixEffect)
        assertTrue(effects[2] is Presentation)
        assertEquals(focus(), focused.focus)
        assertSame(subjectTrack, focused.track)
        // Its keys are read at the source time of each frame: the item starts at 2 s on the output.
        assertEquals(FocusTiming(startUs = 2_000_000L, inUs = 0L, outUs = 2_000_000L, speed = 1.0), focused.timing)
        // The clips either side keep the chain they always shared, with no focus in it.
        assertEquals(null, focusOf(items[0]))
        assertEquals(null, focusOf(items[2]))
        assertEquals(items[0].effects.videoEffects, items[2].effects.videoEffects)
    }

    @Test
    fun `a post nobody focused is built without a track and without a focus`() {
        val plan = RenderPlan.build(graded(listOf(clip("a"), clip("b"))), probes("a", "b"))
        val items = CompositionBuilder.toComposition(plan, emptyList(), null).sequences[0].editedMediaItems
        assertTrue(items.all { item -> item.effects.videoEffects.none { it is FocusEffect } })
    }

    @Test
    fun `a focused clip's frames are read at their own source time, trim and speed and all`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 1_000), clip("b", inMs = 500, outMs = 1_500, speed = 2f).copy(focus = focus()))),
            probes("a", "b"),
        )
        val timing = focusOf(CompositionBuilder.toComposition(plan, emptyList(), null, subjectTracks).sequences[0].editedMediaItems[1])!!.timing
        assertEquals(FocusTiming(startUs = 1_000_000L, inUs = 500_000L, outUs = 1_500_000L, speed = 2.0), timing)
        assertEquals(500.0, timing.sourceMs(1_000_000L), 0.0)
        // A quarter of a second of output at 2x is half a second of source.
        assertEquals(1_000.0, timing.sourceMs(1_250_000L), 0.0)
        // Held to the trim either side, so a stray stamp reads the nearest frame of the clip's own.
        assertEquals(500.0, timing.sourceMs(0L), 0.0)
        assertEquals(1_500.0, timing.sourceMs(9_000_000L), 0.0)
    }

    @Test
    fun `a slowed focused clip is focused before the frames between its frames are made`() {
        val plan = RenderPlan.build(graded(listOf(clip("a", outMs = 1_000, speed = 0.5f).copy(focus = focus()))), probes("a"))
        val effects = CompositionBuilder.toComposition(plan, emptyList(), null, subjectTracks).sequences[0].editedMediaItems[0].effects.videoEffects
        assertEquals(4, effects.size)
        assertTrue(effects[0] is FocusEffect)
        assertTrue(effects[1] is ColorMatrixEffect)
        assertTrue(effects[2] is SlowMotionEffect)
        assertTrue(effects[3] is Presentation)
        assertEquals(0.5, (effects[0] as FocusEffect).timing.speed, 0.0)
    }

    @Test
    fun `a picture's focus is read at the picture's own elapsed time`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 1_000), clip("p", outMs = 1_000).copy(image = true, focus = focus()))),
            probes("a", "p"),
        )
        val timing = focusOf(CompositionBuilder.toComposition(plan, emptyList(), null, subjectTracks).sequences[0].editedMediaItems[1])!!.timing
        assertEquals(FocusTiming(startUs = 1_000_000L, inUs = 0L, outUs = 1_000_000L, speed = 1.0), timing)
        assertEquals(500.0, timing.sourceMs(1_500_000L), 0.0)
    }

    @Test
    fun `a layer's focused clip is timed from where the layer puts it`() {
        val pip = Track("pip", listOf(clip("d", outMs = 900).copy(focus = focus())), startMs = 400, z = 1, opacity = 1f)
        val plan = RenderPlan.build(spec(listOf(clip("a")), tracks = listOf(pip)), probes("a", "d"))
        val layer = CompositionBuilder.toComposition(plan, emptyList(), null, subjectTracks).sequences[0].editedMediaItems
        assertTrue(isBlank(layer[0]))
        val timing = focusOf(layer[1])!!.timing
        assertEquals(plan.tracks[0].placements[0].startUs, timing.startUs)
        assertEquals(400_000L, timing.startUs)
        assertEquals(250.0, timing.sourceMs(650_000L), 0.0)
    }

    @Test
    fun `a transition's tail carries its own focus, timed from its item, its lead included`() {
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", outMs = 1_500).copy(focus = focus()),
                    clip("b", outMs = 1_700).copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000).copy(focus = focus()))),
                ),
            ),
            probes("a", "b"),
        )
        val tail = plan.tails.single()
        // The tail is still its clip carried on - the same focus is the same focus - so it leads.
        assertEquals(100_000L, tail.leadUs)
        val item = CompositionBuilder.toComposition(plan, emptyList(), null, subjectTracks).sequences[1].editedMediaItems.first { !isBlank(it) }
        val effects = item.effects.videoEffects
        val focused = effects.first() as FocusEffect
        assertTrue(effects.last() is TransitionEffect)
        assertEquals(FocusTiming(startUs = tail.itemStartUs, inUs = 1_400_000L, outUs = 2_000_000L, speed = 1.0), focused.timing)
        // The lead's first frame is the source frame the base showed at the same instant.
        assertEquals(1_400.0, focused.timing.sourceMs(1_400_000L), 0.0)
        assertEquals(1_750.0, focused.timing.sourceMs(1_750_000L), 0.0)
    }

    @Test
    fun `a tail whose focus is not its clip's is not that clip carried on, and takes no lead`() {
        val other = focus().copy(blur = 0.03f)
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", outMs = 1_500).copy(focus = focus()),
                    clip("b", outMs = 1_700).copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000).copy(focus = other))),
                ),
            ),
            probes("a", "b"),
        )
        assertEquals(0L, plan.tails.single().leadUs)
    }

    @Test
    fun `a focus whose track was never read is refused, not drawn as no focus`() {
        val plan = RenderPlan.build(spec(listOf(clip("a").copy(focus = focus()))), probes("a"))
        try {
            CompositionBuilder.toComposition(plan, emptyList(), null)
            org.junit.Assert.fail("expected the missing track to be refused")
        } catch (e: IllegalStateException) {
            assertTrue(e.message!!.contains("subject track of a"))
        }
    }
}
