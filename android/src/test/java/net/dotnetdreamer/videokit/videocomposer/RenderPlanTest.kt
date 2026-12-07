package net.dotnetdreamer.videokit.videocomposer

import androidx.media3.common.C
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.floor

/**
 * The timeline arithmetic: where every clip lands after a speed change, how music repeats to cover
 * the video, where voiceover silence goes, and how a web overlay coordinate becomes a GL one.
 *
 * All of it is worth pinning because none of it is visible until a customer watches the result and
 * the music is half a second short or the sticker is on the wrong side of the frame.
 */
class RenderPlanTest {

    private fun clip(
        key: String,
        inMs: Long = 0,
        outMs: Long = 2_000,
        speed: Float = 1f,
        volume: Float = 1f,
        muted: Boolean = false,
        uri: String = "file:///$key.mp4",
        fit: Fit = Fit.CONTAIN,
        crop: Rect? = null,
        rect: Placement? = null,
    ) = Clip(key, uri, inMs, outMs, speed, volume, muted, fit, crop, rect)

    /** Where a picture is drawn, standing as it was drawn unless a test says otherwise. */
    private fun place(x: Float, y: Float, w: Float, h: Float, rotationDeg: Float? = null) =
        Placement(x, y, w, h, rotationDeg)

    private fun track(
        clips: List<Clip>,
        id: String = "pip",
        startMs: Long = 0,
        z: Int = 1,
        opacity: Float = 1f,
    ) = Track(id, clips, startMs, z, opacity)

    private fun spec(
        clips: List<Clip>,
        audio: Audio = Audio(false, 1f, null, emptyList()),
        overlays: List<Overlay> = emptyList(),
        filter: List<FilterOp> = emptyList(),
        posterAtMs: Long = 0,
        tracks: List<Track> = emptyList(),
        durationMs: Long = 0,
    ) = ComposeSpec(
        jobId = "job",
        batchId = "post",
        clips = clips,
        output = Output(720, 1280, 30, 4_000_000, 128_000),
        filter = filter,
        overlays = overlays,
        audio = audio,
        posterAtMs = posterAtMs,
        tracks = tracks,
        durationMs = durationMs,
    )

    private fun probe(durationMs: Long, hasAudio: Boolean = true) =
        ProbedInput(durationMs, hasAudio, hasVideo = true)

    /* ------------------------------------------------------------------------------------- */
    /* Pictures                                                                                */
    /* ------------------------------------------------------------------------------------- */

    /** A picture as the parser hands one over: 1x and muted, whatever the wire said. */
    private fun picture(key: String, outMs: Long) =
        Clip(key, "content://media/external/images/media/$key", 0, outMs, 1f, 1f, true, Fit.COVER, image = true)

    private val pictureProbe = ProbedInput(0L, hasAudio = false, hasVideo = true, imageMimeType = "image/jpeg")

    @Test
    fun `a picture is planned at its whole trim, silent, and carries the type its probe read`() {
        val still = picture("p", outMs = 3_000)
        val plan = RenderPlan.build(
            spec(listOf(clip("a"), still)),
            mapOf("file:///a.mp4" to probe(2_000), still.uri to pictureProbe),
        )

        assertEquals(3_000_000L, plan.clips[1].outDurUs)
        assertEquals(2_000_000L, plan.prefixOutUs[1])
        assertEquals(5_000_000L, plan.totalUs)
        assertTrue(plan.clips[1].removeAudio)
        assertEquals("image/jpeg", plan.clips[1].imageMimeType)
        // The video beside it is exactly what it was before pictures existed.
        assertNull(plan.clips[0].imageMimeType)
        assertFalse(plan.clips[0].removeAudio)
    }

    @Test
    fun `only a video below 1x is slowed, and every copy of it says so`() {
        val still = picture("p", outMs = 1_000)
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a", speed = 0.25f),
                    clip("b", speed = 0.999f),
                    clip("c", speed = 1f),
                    clip("d", speed = 2f),
                    still,
                    // A hand-built picture at half speed is still a picture: Media3 emits a still at
                    // the output's rate whatever its speed says.
                    still.copy(key = "q", speed = 0.5f),
                ),
                tracks = listOf(track(listOf(clip("e", outMs = 30_000, speed = 0.5f)))),
            ),
            mapOf(
                "file:///a.mp4" to probe(2_000),
                "file:///b.mp4" to probe(2_000),
                "file:///c.mp4" to probe(2_000),
                "file:///d.mp4" to probe(2_000),
                "file:///e.mp4" to probe(30_000),
                still.uri to pictureProbe,
            ),
        )
        assertEquals(listOf(true, true, false, false, false, false), plan.clips.map { it.slowed })
        // The layer clip was cut to the room the base leaves, and the cut copy is still slowed.
        val layerClip = plan.tracks[0].clips[0]
        assertTrue(layerClip.outUs < 30_000_000L)
        assertTrue(layerClip.slowed)
    }

    @Test
    fun `a picture's length is never clamped to a probed duration, because it has none`() {
        val still = picture("p", outMs = 45_000)
        val plan = RenderPlan.build(spec(listOf(still)), mapOf(still.uri to pictureProbe))

        assertEquals(45_000_000L, plan.clips[0].outDurUs)
        assertEquals(45_000_000L, plan.totalUs)
    }

    @Test
    fun `a post of pictures alone carries no sound of its own`() {
        val first = picture("p", outMs = 1_000)
        val second = picture("q", outMs = 1_000)
        val plan = RenderPlan.build(
            spec(listOf(first, second)),
            mapOf(first.uri to pictureProbe, second.uri to pictureProbe),
        )

        assertFalse(plan.videoSeqHasAudio)
        assertEquals(2_000_000L, plan.totalUs)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `clips are laid end to end on the output timeline`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 2_000), clip("b", outMs = 3_000))),
            mapOf("file:///a.mp4" to probe(5_000), "file:///b.mp4" to probe(5_000)),
        )
        assertEquals(0L, plan.prefixOutUs[0])
        assertEquals(2_000_000L, plan.prefixOutUs[1])
        assertEquals(5_000_000L, plan.totalUs)
    }

    @Test
    fun `a base shorter than a millisecond is not padded past what was planned`() {
        // One millisecond of source at the fastest speed plans 250 us of output. A floor of a whole
        // millisecond on the total would claim three quarters of a millisecond that no clip fills,
        // and every layer is cut to the total and every trailing gap measured from it.
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 1, speed = 4f))),
            mapOf("file:///a.mp4" to probe(1)),
        )
        assertEquals(250L, plan.clips[0].outDurUs)
        assertEquals(250L, plan.totalUs)
    }

    @Test
    fun `a sped up clip is planned at the length media3 will actually give it`() {
        // 2 ms of source at 3x is 666.67 us of output. Media3 FLOORS that, in
        // SpeedProviderUtil.getDurationAfterSpeedProviderApplied, so the plan has to floor it too:
        // rounding to 667 claims a microsecond the item does not have, and the alpha gate is timed
        // off the plan. One microsecond is one whole compositor frame's worth of disagreement,
        // because the gap that follows puts its first blank frame on its own first microsecond and
        // media3's gap bitmap is opaque black. This speed is deliberately one where rounding and
        // flooring differ; at 0.25x they agree and the bug hides.
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 2, speed = 3f))),
            mapOf("file:///a.mp4" to probe(2)),
        )
        assertEquals(666L, plan.clips[0].outDurUs)
        assertEquals(666L, plan.totalUs)
    }

    @Test
    fun `speed shortens a clip on the output timeline but not its trim`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 4_000, speed = 2f))),
            mapOf("file:///a.mp4" to probe(10_000)),
        )
        assertEquals(2_000_000L, plan.totalUs)
        assertEquals(4_000_000L, plan.clips[0].outUs)
        assertEquals(0L, plan.clips[0].inUs)
    }

    @Test
    fun `half speed doubles the output duration`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 3_000, speed = 0.5f))),
            mapOf("file:///a.mp4" to probe(10_000)),
        )
        assertEquals(6_000_000L, plan.totalUs)
    }

    @Test
    fun `a stale out point is clamped to the probed duration`() {
        val plan = RenderPlan.build(
            // The manifest thinks the clip is ten seconds; the file is only four.
            spec(listOf(clip("a", outMs = 10_000))),
            mapOf("file:///a.mp4" to probe(4_000)),
        )
        assertEquals(4_000_000L, plan.clips[0].outUs)
        assertEquals(4_000_000L, plan.totalUs)
    }

    @Test
    fun `audio is dropped when the clip is muted, silent or globally muted`() {
        val muted = RenderPlan.build(
            spec(listOf(clip("a", muted = true))),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertTrue(muted.clips[0].removeAudio)
        assertFalse(muted.videoSeqHasAudio)

        val noTrack = RenderPlan.build(
            spec(listOf(clip("a"))),
            mapOf("file:///a.mp4" to probe(2_000, hasAudio = false)),
        )
        assertTrue(noTrack.clips[0].removeAudio)

        val globallyMuted = RenderPlan.build(
            spec(listOf(clip("a")), audio = Audio(true, 1f, null, emptyList())),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertTrue(globallyMuted.clips[0].removeAudio)
    }

    @Test
    fun `the global original volume multiplies each clip's own`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", volume = 0.5f)),
                audio = Audio(false, 0.5f, null, emptyList()),
            ),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertEquals(0.25f, plan.clips[0].gain, 1e-6f)
        assertFalse(plan.clips[0].removeAudio)
        assertTrue(plan.videoSeqHasAudio)
    }

    @Test
    fun `one clip keeping its sound is enough for the sequence to carry audio`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", muted = true), clip("b"))),
            mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000)),
        )
        assertTrue(plan.videoSeqHasAudio)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `a job's plan without the overlays' pixels is the same plan in every other respect`() {
        val overlays = listOf(
            Overlay("a", "data:image/png;base64,iVBORw0KGgo=", 0.1f, 0.2f, 100, 40, 30f, 0, 1_000, 0.5f),
            Overlay("b", "data:image/png;base64,AAAA", 0.9f, 0.9f, 720, 1280, 0f, 500, 1_500, 1f),
        )
        val full = spec(
            listOf(clip("a"), clip("b", speed = 2f)),
            overlays = overlays,
            filter = listOf(FilterOp.Sepia(0.5f)),
        )
        val probes = mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000))
        val plan = RenderPlan.build(full, probes)
        val kept = RenderPlan.build(full.withoutOverlayPixels(), probes)

        assertTrue(kept.overlays.all { it.png.isEmpty() })
        assertTrue(kept.spec.overlays.all { it.png.isEmpty() })
        // Everything the render reads after the decode - the placements and their times, and the
        // whole of the timeline - is untouched.
        assertEquals(plan.overlays.map { it.copy(png = "") }, kept.overlays)
        assertEquals(full.copy(overlays = overlays.map { it.copy(png = "") }), kept.spec)
        assertEquals(plan.clips, kept.clips)
        assertEquals(plan.totalUs, kept.totalUs)
        assertEquals(plan.baseUs, kept.baseUs)
        assertEquals(plan.tracks, kept.tracks)
        assertEquals(plan.tails, kept.tails)
        assertEquals(plan.posterAtUs, kept.posterAtUs)
        assertEquals(plan.videoSeqHasAudio, kept.videoSeqHasAudio)
        assertTrue(plan.colorMatrix!!.m.contentEquals(kept.colorMatrix!!.m))
    }

    @Test
    fun `overlay coordinates move from web space to GL space`() {
        val overlay = Overlay("o", "data:image/png;base64,x", 0.1f, 0.1f, 100, 40, 30f, 0, 1_000, 1f)
        val plan = RenderPlan.build(
            spec(listOf(clip("a")), overlays = listOf(overlay)),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        val placed = plan.overlays[0]
        // Top-left in web space is top-left in GL space: x goes -1..1, y flips to point up.
        assertEquals(-0.8f, placed.anchorX, 1e-6f)
        assertEquals(0.8f, placed.anchorY, 1e-6f)
        // CSS rotates clockwise, GL counter-clockwise.
        assertEquals(-30f, placed.rotationGlDeg, 1e-6f)
        assertEquals(0L, placed.startUs)
        assertEquals(1_000_000L, placed.endUs)
    }

    @Test
    fun `an overlay at the bottom right maps to the positive x negative y corner`() {
        val overlay = Overlay("o", "data:image/png;base64,x", 0.9f, 0.9f, 10, 10, 0f, 0, 500, 1f)
        val plan = RenderPlan.build(
            spec(listOf(clip("a")), overlays = listOf(overlay)),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertEquals(0.8f, plan.overlays[0].anchorX, 1e-6f)
        assertEquals(-0.8f, plan.overlays[0].anchorY, 1e-6f)
    }

    /* ------------------------------------------------------------------------------------- */

    private val output = Output(720, 1280, 30, 4_000_000, 128_000)

    /** A square source against the 9:16 output, which is the case where every fit shows its hand. */
    private fun window(
        fit: Fit = Fit.CONTAIN,
        crop: Rect? = null,
        rect: Placement? = null,
        sourceW: Int = 1_000,
        sourceH: Int = 1_000,
    ) = RenderPlan.sourceWindow(clip("a", fit = fit, crop = crop, rect = rect), output, sourceW, sourceH)

    private fun assertRect(x: Float, y: Float, w: Float, h: Float, actual: Rect) {
        assertEquals("x", x, actual.x, 1e-5f)
        assertEquals("y", y, actual.y, 1e-5f)
        assertEquals("w", w, actual.w, 1e-5f)
        assertEquals("h", h, actual.h, 1e-5f)
    }

    @Test
    fun `only a clip that asks for a crop or a rect is reframed`() {
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a"),
                    clip("b", crop = Rect(0.25f, 0.25f, 0.5f, 0.5f)),
                    clip("c", rect = place(0f, 0f, 1f, 0.5f)),
                ),
            ),
            emptyMap(),
        )
        assertFalse(plan.clips[0].reframed)
        assertTrue(plan.clips[1].reframed)
        assertTrue(plan.clips[2].reframed)
    }

    @Test
    fun `with no crop and no rect the window is what contain and cover always meant`() {
        // Contain: the output frame reaches past the top and bottom of the source, and what it
        // reaches is nothing at all - which is exactly where the black bars come from.
        assertRect(0f, -0.3888889f, 1f, 1.7777778f, window())
        // Cover: the frame stops inside the source, and the sides it stops short of are the crop.
        assertRect(0.21875f, 0f, 0.5625f, 1f, window(fit = Fit.COVER))
    }

    @Test
    fun `the fit measures the cropped picture and not the original`() {
        // Half of a square is still square, so this letterboxes like the whole frame would - but
        // against the crop, so the window is half as wide and the bars are half as deep.
        assertRect(0.25f, 0.0555556f, 0.5f, 0.8888889f, window(crop = Rect(0.25f, 0.25f, 0.5f, 0.5f)))
    }

    @Test
    fun `a rect fits the picture within itself rather than within the frame`() {
        // The top half of a 9:16 frame is 720x640, so a square source lands 640x640 inside it with
        // pillarboxing of its own, and the bottom half of the output is off the source entirely.
        assertRect(-0.0625f, 0f, 1.125f, 2f, window(rect = place(0f, 0f, 1f, 0.5f)))
        // Cover fills that same half and loses the top and bottom of the source instead.
        assertRect(0f, 0.0555556f, 1f, 1.7777778f, window(fit = Fit.COVER, rect = place(0f, 0f, 1f, 0.5f)))
    }

    @Test
    fun `a cover picture is cut to its rectangle before it is placed, so none of it spills past the edges`() {
        // The square source covering the top half of the frame, as above: the half shows the
        // source's middle 8/9.
        val clip = clip("a", fit = Fit.COVER, rect = place(0f, 0f, 1f, 0.5f))
        val (source, target) = RenderPlan.fitBoxes(clip, output, 1_000, 1_000, Rect(0f, 0f, 1f, 0.5f))
        assertRect(0f, 0.0555556f, 1f, 0.8888889f, source)
        assertRect(0f, 0f, 1f, 0.5f, target)

        // The window, the same map as ONE matrix, puts the source's bottom edge 1/32 of the frame
        // below the half - drawn over whatever is under it, because only the frame's own edges clip
        // a single matrix. That is what this pair is for.
        val window = window(fit = Fit.COVER, rect = place(0f, 0f, 1f, 0.5f))
        assertEquals(0.53125f, (1f - window.y) / window.h, 1e-5f)

        // Through the cut the source box opens out onto exactly the -1..1 square (y up), and the rest
        // of the source - its top and bottom 1/18 - lands outside it, where Media3 clips it away...
        val cut = RenderPlan.cutOnto(source)
        assertEquals(1f, cut.y(1f - 2f * source.y), 1e-5f)
        assertEquals(-1f, cut.y(1f - 2f * (source.y + source.h)), 1e-5f)
        assertEquals(-1f, cut.x(-1f), 1e-5f)
        assertEquals(1f, cut.x(1f), 1e-5f)
        assertTrue(cut.y(1f) > 1f)
        assertTrue(cut.y(-1f) < -1f)

        // ...and the placement puts that square on the half and nowhere else: from the frame's top
        // edge (NDC 1) down to its middle (NDC 0), across the whole width.
        val placed = RenderPlan.placeInto(target)
        assertEquals(1f, placed.y(1f), 1e-5f)
        assertEquals(0f, placed.y(-1f), 1e-5f)
        assertEquals(-1f, placed.x(-1f), 1e-5f)
        assertEquals(1f, placed.x(1f), 1e-5f)
    }

    @Test
    fun `a rect in the bottom right corner puts the source in the bottom right corner`() {
        // A 9:16 source into a 9:16 quarter-frame: no bars anywhere, so the window is purely the
        // output frame seen from the source - twice its size, with the source at the far corner.
        assertRect(
            -1f, -1f, 2f, 2f,
            window(rect = place(0.5f, 0.5f, 0.5f, 0.5f), sourceW = 360, sourceH = 640),
        )
    }

    @Test
    fun `the source window is the upright rectangle's, whatever the angle`() {
        // The fit is measured BEFORE the turn and the fitted result is turned as one piece, so an
        // angle must not reach this arithmetic at all. Fitting into the turned rectangle's bounding
        // box instead would swell and shrink the picture as the customer spun it.
        val upright = window(rect = place(0f, 0f, 1f, 0.5f))
        val turned = window(rect = place(0f, 0f, 1f, 0.5f, rotationDeg = 37f))
        assertEquals(upright, turned)
    }

    @Test
    fun `a turn reaches the plan as the counter-clockwise degrees GL counts`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", rect = place(0.1f, 0.1f, 0.5f, 0.5f, rotationDeg = 30f)))),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        // The wire counts clockwise, as CSS does, and a positive z-rotation in a y-up frame turns
        // the other way - the same flip an overlay's angle takes two fields above.
        assertEquals(-30f, plan.clips[0].rotationGlDeg, 1e-6f)
        assertTrue(plan.clips[0].reframed)
    }

    @Test
    fun `a rectangle nobody turned carries no turn at all`() {
        // Three readings have to collapse to the same 0, because the transform is built with no
        // rotation in it for that value and a whole turn IS the upright rectangle.
        val plan = RenderPlan.build(
            spec(
                listOf(
                    clip("a"),
                    clip("b", rect = place(0f, 0f, 1f, 0.5f)),
                    clip("c", rect = place(0f, 0f, 1f, 0.5f, rotationDeg = -720f)),
                    clip("d", rect = place(0f, 0f, 1f, 0.5f, rotationDeg = Float.NaN)),
                ),
            ),
            emptyMap(),
        )
        for (planned in plan.clips) assertEquals(0f, planned.rotationGlDeg, 0f)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `a spec with no layers plans the single-sequence composition`() {
        val plan = RenderPlan.build(spec(listOf(clip("a"))), mapOf("file:///a.mp4" to probe(2_000, hasAudio = false)))
        assertTrue(plan.tracks.isEmpty())
        assertTrue(plan.singleSequence)
        // A clip's sound is a sequence of its own beside the pictures, so a post anybody hears is two.
        assertFalse(RenderPlan.build(spec(listOf(clip("a"))), mapOf("file:///a.mp4" to probe(2_000))).singleSequence)
        // The base track's clips are drawn into the output frame, which is what every clip did
        // before layers existed and is the whole of what "absent means exactly today" buys.
        assertEquals(720, plan.clips[0].frame.width)
        assertEquals(1280, plan.clips[0].frame.height)
        assertFalse(plan.clips[0].reframed)
    }

    @Test
    fun `a layer's clips are laid end to end from its own start time`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 10_000)),
                tracks = listOf(
                    track(
                        listOf(clip("b", outMs = 2_000), clip("c", outMs = 3_000)),
                        startMs = 4_000,
                    ),
                ),
            ),
            mapOf(
                "file:///a.mp4" to probe(10_000),
                "file:///b.mp4" to probe(2_000),
                "file:///c.mp4" to probe(3_000),
            ),
        )
        val layer = plan.tracks[0]
        assertEquals(2, layer.clips.size)
        // A second sequence, so Transformer's own percentage is an average of two and the renderer
        // has to read the frame timestamps instead.
        assertFalse(plan.singleSequence)
        // `startMs` DELAYS the layer, so its first clip begins at four seconds and plays from its
        // own first frame. Laying it out from zero and hiding it until four would put the fourth
        // second of the clip on screen at the moment the customer expects its first.
        assertEquals(4_000_000L, layer.startUs)
        assertEquals(4_000_000L, layer.placements[0].startUs)
        assertEquals(6_000_000L, layer.placements[0].endUs)
        assertEquals(6_000_000L, layer.placements[1].startUs)
        assertEquals(9_000_000L, layer.placements[1].endUs)
        assertEquals(9_000_000L, layer.endUs)
        // The second before the base ends is what the trailing gap in the layer's sequence covers.
        assertEquals(1_000_000L, plan.totalUs - layer.endUs)
    }

    @Test
    fun `a layer that starts late is still cut at the base track's end`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 10_000)),
                tracks = listOf(track(listOf(clip("b", outMs = 5_000)), startMs = 8_000)),
            ),
            mapOf("file:///a.mp4" to probe(10_000), "file:///b.mp4" to probe(5_000)),
        )
        val layer = plan.tracks[0]
        // Two seconds of room left, so five seconds of clip become two. The delay eats into the
        // layer exactly as it does on iOS, where the room is measured from the same cursor.
        assertEquals(1, layer.clips.size)
        assertEquals(2_000_000L, layer.clips[0].outDurUs)
        assertEquals(8_000_000L, layer.placements[0].startUs)
        assertEquals(10_000_000L, layer.endUs)
        // Nothing left over, so the sequence needs no trailing gap.
        assertEquals(0L, plan.totalUs - layer.endUs)
    }

    @Test
    fun `a layer that starts after the base has ended is dropped`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 3_000)),
                tracks = listOf(track(listOf(clip("b", outMs = 2_000)), startMs = 5_000)),
            ),
            mapOf("file:///a.mp4" to probe(3_000, hasAudio = false), "file:///b.mp4" to probe(2_000)),
        )
        // A layer with no room shows nothing anywhere, so it buys a decoder and a compositor input
        // for nothing. Dropping it puts the render back on the single-sequence path it would have
        // taken had the manifest never mentioned the layer - for a base nobody hears, the one post
        // that is a single sequence.
        assertTrue(plan.tracks.isEmpty())
        assertTrue(plan.singleSequence)
    }

    @Test
    fun `a layer is hidden before it starts and after it ends`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 10_000)),
                tracks = listOf(
                    track(
                        listOf(clip("b", outMs = 3_000), clip("c", outMs = 2_000)),
                        startMs = 2_000,
                    ),
                ),
            ),
            mapOf(
                "file:///a.mp4" to probe(10_000),
                "file:///b.mp4" to probe(3_000),
                "file:///c.mp4" to probe(2_000),
            ),
        )
        val layer = plan.tracks[0]
        val hidden = RenderPlan.PlannedTrack.HIDDEN
        // Nothing before the first clip: the base shows through, and the black frames of the gap
        // that carries the delay are hidden by the same answer.
        assertEquals(hidden, layer.visibleIndexAt(0L))
        assertEquals(hidden, layer.visibleIndexAt(1_999_999L))
        assertEquals(0, layer.visibleIndexAt(2_000_000L))
        assertEquals(0, layer.visibleIndexAt(4_999_999L))
        // The clips follow one another with no instant belonging to both.
        assertEquals(1, layer.visibleIndexAt(5_000_000L))
        assertEquals(1, layer.visibleIndexAt(6_999_999L))
        // And nothing after the last clip, whatever Media3 is still holding on that input.
        assertEquals(7_000_000L, layer.endUs)
        assertEquals(hidden, layer.visibleIndexAt(7_000_000L))
        assertEquals(hidden, layer.visibleIndexAt(9_999_999L))
    }

    @Test
    fun `a layer is cut to the base track's length`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 3_000)),
                tracks = listOf(track(listOf(clip("b", outMs = 5_000), clip("c", outMs = 5_000)))),
            ),
            mapOf(
                "file:///a.mp4" to probe(3_000),
                "file:///b.mp4" to probe(5_000),
                "file:///c.mp4" to probe(5_000),
            ),
        )
        val layer = plan.tracks[0]
        // The second clip never starts, and the first loses the two seconds it would have run past
        // the base - the base is what the post's length is measured by.
        assertEquals(1, layer.clips.size)
        assertEquals(3_000_000L, layer.clips[0].outDurUs)
        assertEquals(3_000_000L, layer.clips[0].outUs - layer.clips[0].inUs)
        assertEquals(3_000_000L, layer.placements[0].endUs)
    }

    @Test
    fun `a layer clip with under a millisecond of source left to show is dropped, not overrun`() {
        // A base that does not land on a whole millisecond, which is what a speed change makes of
        // one: 1000 ms at 3x is 333_333 us. The layer's first clip then leaves 333 us of room, and
        // at the slowest speed the shortest item this engine emits - one millisecond of source -
        // would occupy four milliseconds of the output and end 3_667 us past the base.
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 1_000, speed = 3f)),
                tracks = listOf(
                    track(listOf(clip("b", outMs = 333), clip("c", outMs = 2_000, speed = 0.25f))),
                ),
            ),
            mapOf(
                "file:///a.mp4" to probe(1_000),
                "file:///b.mp4" to probe(1_000),
                "file:///c.mp4" to probe(2_000),
            ),
        )
        assertEquals(333_333L, plan.totalUs)
        val layer = plan.tracks[0]
        assertEquals(1, layer.clips.size)
        assertEquals(333_000L, layer.endUs)
        // The whole point: the layer sequence is the compositor's primary input, so an end past the
        // base is a post longer than the base, and the trailing gap that would pad it back would
        // have a negative duration.
        assertTrue(layer.endUs <= plan.totalUs)
        assertTrue(plan.totalUs - layer.endUs > 0L)
    }

    @Test
    fun `a layer clip that exactly fills the room left is still kept`() {
        // 4_000 us of room and a quarter-speed clip: one millisecond of source stretches to exactly
        // the room available, so the refusal above must not take this clip as well.
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a", outMs = 1_000)),
                tracks = listOf(
                    track(listOf(clip("b", outMs = 996), clip("c", outMs = 2_000, speed = 0.25f))),
                ),
            ),
            mapOf(
                "file:///a.mp4" to probe(1_000),
                "file:///b.mp4" to probe(1_000),
                "file:///c.mp4" to probe(2_000),
            ),
        )
        val layer = plan.tracks[0]
        assertEquals(2, layer.clips.size)
        assertEquals(1_000L, layer.clips[1].outUs - layer.clips[1].inUs)
        assertEquals(4_000L, layer.clips[1].outDurUs)
        assertEquals(1_000_000L, layer.endUs)
        assertEquals(plan.totalUs, layer.endUs)
    }

    @Test
    fun `a layer clip is drawn at the size of its rectangle and anchored at its centre`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    track(listOf(clip("b", fit = Fit.COVER, rect = place(0f, 0.5f, 1f, 0.5f)))),
                ),
            ),
            mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000)),
        )
        val layer = plan.tracks[0]
        // The bottom half of a 9:16 frame is 720 x 640, and its centre is halfway down the frame,
        // which is -0.5 once the axis is flipped to point up.
        assertEquals(720, layer.clips[0].frame.width)
        assertEquals(640, layer.clips[0].frame.height)
        assertEquals(0f, layer.placements[0].anchorX, 1e-6f)
        assertEquals(-0.5f, layer.placements[0].anchorY, 1e-6f)
        // The rectangle has become the frame, so it is gone from the clip: a fit measures the frame
        // it is drawn in, and leaving the rectangle on would place the picture inside it twice.
        assertNull(layer.clips[0].clip.rect)
        assertFalse(layer.clips[0].reframed)
    }

    @Test
    fun `a layer clip keeps its crop and measures it against the layer's own frame`() {
        // The picture-in-picture preset: a square in OUTPUT pixels, 0.36 of the frame's width, in
        // the top-left corner. Both sides come out at 259 px, which is what makes it a square.
        val pip = place(0.04f, 0.0225f, 0.36f, 0.2025f)
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    track(
                        listOf(clip("b", fit = Fit.COVER, crop = Rect(0.25f, 0.25f, 0.5f, 0.5f), rect = pip)),
                    ),
                ),
            ),
            mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000)),
        )
        val placed = plan.tracks[0].clips[0]
        assertEquals(259, placed.frame.width)
        assertEquals(259, placed.frame.height)
        assertTrue(placed.reframed)
        assertEquals(0.25f, placed.clip.crop!!.x, 1e-6f)
        // Anchored at the centre of the square, which is its inset plus half its side.
        assertEquals(2f * (0.04f + 0.18f) - 1f, plan.tracks[0].placements[0].anchorX, 1e-6f)
        assertEquals(1f - 2f * (0.0225f + 0.10125f), plan.tracks[0].placements[0].anchorY, 1e-6f)
    }

    @Test
    fun `a layer is turned where it is placed, not inside its own frame`() {
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    track(listOf(clip("b", rect = place(0.5f, 0.5f, 0.5f, 0.5f, rotationDeg = 45f)))),
                ),
            ),
            mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000)),
        )
        val layer = plan.tracks[0]
        // The rectangle has become the layer's frame, so a turn applied inside it would cut the
        // layer's own corners off. The compositor turns the finished layer about its anchor
        // instead, and the clip that draws it stands as it was drawn.
        assertEquals(-45f, layer.placements[0].rotationGlDeg, 1e-6f)
        assertEquals(0f, layer.clips[0].rotationGlDeg, 0f)
        assertNull(layer.clips[0].clip.rect)
        // The anchor is still the rectangle's centre: a turn moves the picture, never the pivot.
        assertEquals(0.5f, layer.placements[0].anchorX, 1e-6f)
        assertEquals(-0.5f, layer.placements[0].anchorY, 1e-6f)
    }

    @Test
    fun `a layer's sound follows the same rules as the base track's`() {
        val loud = RenderPlan.build(
            spec(listOf(clip("a")), tracks = listOf(track(listOf(clip("b", volume = 0.5f))))),
            mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000)),
        )
        assertTrue(loud.tracks[0].hasAudio)
        assertEquals(0.5f, loud.tracks[0].clips[0].gain, 1e-6f)

        val silent = RenderPlan.build(
            spec(
                listOf(clip("a")),
                audio = Audio(true, 1f, null, emptyList()),
                tracks = listOf(track(listOf(clip("b")))),
            ),
            mapOf("file:///a.mp4" to probe(2_000), "file:///b.mp4" to probe(2_000)),
        )
        // The spec-level mute reaches a layer's clips exactly as it reaches the base track's.
        assertFalse(silent.tracks[0].hasAudio)
        assertTrue(silent.tracks[0].clips[0].removeAudio)
    }

    @Test
    fun `layers are ordered bottom to top by z, and a tie keeps the order it arrived in`() {
        // With one extra layer z was reliably 1 and any sort would have done. With fifteen of them
        // it is the only thing saying which picture is on top, and a tie is reachable: the editor
        // hands out one above the highest z, so two layers can only share a place after a removal
        // from the middle.
        val plan = RenderPlan.build(
            spec(
                listOf(clip("a")),
                tracks = listOf(
                    track(listOf(clip("b")), id = "high", z = 9),
                    track(listOf(clip("c")), id = "tie-first", z = 3),
                    track(listOf(clip("d")), id = "tie-second", z = 3),
                    track(listOf(clip("e")), id = "low", z = 1),
                ),
            ),
            mapOf(
                "file:///a.mp4" to probe(2_000),
                "file:///b.mp4" to probe(2_000),
                "file:///c.mp4" to probe(2_000),
                "file:///d.mp4" to probe(2_000),
                "file:///e.mp4" to probe(2_000),
            ),
        )
        assertEquals(
            listOf("low", "tie-first", "tie-second", "high"),
            plan.tracks.map { it.id },
        )
        // The plan says bottom to top and CompositionBuilder registers the sequences in reverse,
        // because Media3 blends its compositor inputs from the LAST registered to the first. The
        // last entry here is therefore the first sequence in the composition.
        assertEquals("high", plan.tracks.last().id)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `a non-looping track shorter than the video plays once`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 10_000)), audio = Audio(false, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(10_000), "file:///m.m4a" to probe(3_000)),
        )
        val musicPlan = plan.music!!
        assertEquals(1, musicPlan.items.size)
        assertEquals(0L, musicPlan.leadGapUs)
        assertEquals(3_000_000L, musicPlan.items[0].outUs - musicPlan.items[0].inUs)
    }

    @Test
    fun `a looping track repeats and the last repetition is clipped to the video's end`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 10_000)), audio = Audio(false, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(10_000), "file:///m.m4a" to probe(3_000)),
        )
        val items = plan.music!!.items
        // Ten seconds of video, a three-second track: four repetitions, the last one a second long.
        assertEquals(4, items.size)
        assertEquals(1_000_000L, items.last().outUs - items.last().inUs)
        val total = items.sumOf { it.outUs - it.inUs }
        assertEquals(10_000_000L, total)
    }

    @Test
    fun `extra music lanes plan sequential and overlapping clips independently`() {
        fun sound(uri: String, start: Long, end: Long) =
            Music(uri, start, 0, 2_000, 0.5f, loop = false, fadeInMs = 0, fadeOutMs = 0, endMs = end)
        val legacy = sound("file:///legacy.m4a", 0, 4_000)
        val audio = Audio(false, 1f, legacy, emptyList(), musicTracks = listOf(
            listOf(sound("file:///one.m4a", 0, 1_000), sound("file:///two.m4a", 1_000, 3_000)),
            listOf(sound("file:///overlap.m4a", 500, 2_500)),
        ))
        val plan = RenderPlan.build(spec(listOf(clip("a", outMs = 4_000)), audio = audio), emptyMap())
        assertEquals(3, plan.musicTracks.size)
        assertEquals(4, plan.extraAudioSequences) // Legacy music plus three clips, each mixed separately.
        assertEquals(listOf(0L, 1_000_000L, 500_000L), plan.musicTracks.map { it.items.first().atUs })
        assertEquals(listOf(1_000_000L, 3_000_000L, 2_500_000L), plan.musicTracks.map { it.items.last().atUs + it.items.last().outUs - it.items.last().inUs })
    }

    @Test
    fun `music phase beyond a cycle starts partway through then loops the whole section`() {
        val music = Music(
            "file:///m.m4a", 1_000, 2_000, 5_000, 1f,
            loop = true, fadeInMs = 500, fadeOutMs = 400, endMs = 7_500, phaseMs = 7_500,
        )
        val plan = musicPlan(music, videoMs = 10_000, trackMs = 12_000)
        val items = plan.music!!.items
        assertEquals(1_000_000L, plan.music!!.leadGapUs)
        assertEquals(listOf(3_500_000L, 2_000_000L, 2_000_000L), items.map { it.inUs })
        assertEquals(listOf(5_000_000L, 5_000_000L, 4_000_000L), items.map { it.outUs })
        assertEquals(listOf(1_000_000L, 2_500_000L, 5_500_000L), items.map { it.atUs })
        assertEquals(7_500_000L, items.last().atUs + items.last().outUs - items.last().inUs)
        assertEquals(1f, musicGainAt(plan, 2_500_000L), 1e-6f)
        assertEquals(0.5f, musicGainAt(plan, 7_300_000L), 1e-3f)
    }

    @Test
    fun `music phase wraps against the probed section length`() {
        // The editor can send an open-ended outMs, and its WebView duration may differ from the
        // device probe. The device's actual 12 s section sets the phase and the loop seam.
        val music = Music("file:///m.m4a", 0, 0, 3_600_000, 1f,
            loop = true, fadeInMs = 0, fadeOutMs = 0, phaseMs = 25_000)
        val items = musicPlan(music, videoMs = 24_000, trackMs = 12_000).music!!.items
        assertEquals(listOf(1_000_000L, 0L, 0L), items.map { it.inUs })
        assertEquals(listOf(12_000_000L, 12_000_000L, 1_000_000L), items.map { it.outUs })
        assertEquals(listOf(0L, 11_000_000L, 23_000_000L), items.map { it.atUs })
    }

    @Test
    fun `negative music phase wraps against the probed section length`() {
        val music = Music("file:///m.m4a", 0, 0, 3_600_000, 1f,
            loop = true, fadeInMs = 0, fadeOutMs = 0, phaseMs = -5_000)
        val items = musicPlan(music, videoMs = 12_000, trackMs = 12_000).music!!.items
        assertEquals(listOf(7_000_000L, 0L), items.map { it.inUs })
        assertEquals(listOf(12_000_000L, 7_000_000L), items.map { it.outUs })
        assertEquals(listOf(0L, 5_000_000L), items.map { it.atUs })
    }

    @Test
    fun `non-looping music phase plays only the remaining first pass`() {
        val music = Music("file:///m.m4a", 0, 2_000, 5_000, 1f,
            loop = false, fadeInMs = 0, fadeOutMs = 0, phaseMs = 4_500)
        val items = musicPlan(music, videoMs = 10_000, trackMs = 12_000).music!!.items
        assertEquals(1, items.size)
        assertEquals(3_500_000L, items.single().inUs)
        assertEquals(5_000_000L, items.single().outUs)
    }

    @Test
    fun `phase near section end does not produce an empty first pass`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f,
            loop = true, fadeInMs = 0, fadeOutMs = 0, phaseMs = 2_999)
        val items = musicPlan(music, videoMs = 3_000, trackMs = 3_000).music!!.items
        assertEquals(listOf(1_000L, 2_999_000L), items.map { it.outUs - it.inUs })
        assertTrue(items.all { it.outUs > it.inUs })
    }

    /*
     * THE DROP DID NOT EXPORT ON A PHONE. Its 16 s score looped under a post whose speeds summed to
     * 16.000074 s, and the plan added a second repetition 74 us long. Media3 measures an item's
     * progress in whole milliseconds, so that item had a duration of 0, and `Util.percentInt` divided
     * by it the first time the export's progress was polled on it: "divide by zero", every time.
     */
    @Test
    fun `a looping track is not repeated for a sliver of the video's rounding`() {
        val music = Music("file:///m.m4a", 0, 0, 16_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(
                // 14.15 s, and 1.721 s of footage slowed to 40/43: 1.850074 s of output, not 1.85.
                listOf(clip("a", outMs = 14_150), clip("b", outMs = 1_721, speed = 0.9302325581395349f)),
                audio = Audio(true, 1f, music, emptyList()),
            ),
            mapOf(
                "file:///a.mp4" to probe(20_000),
                "file:///b.mp4" to probe(20_000),
                "file:///m.m4a" to probe(16_000),
            ),
        )
        // The premise: the video runs past 16 s, by less than a frame.
        assertTrue(plan.totalUs > 16_000_000L && plan.totalUs < 16_000_000L + 33_333L)
        val items = plan.music!!.items
        assertEquals(1, items.size)
        assertEquals(16_000_000L, items.single().outUs - items.single().inUs)
    }

    @Test
    fun `a looping track stops at its own stop, the last repetition clipped there`() {
        val music = Music("file:///m.m4a", 1_000, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 400, endMs = 7_500)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 10_000)), audio = Audio(false, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(10_000), "file:///m.m4a" to probe(3_000)),
        )
        val items = plan.music!!.items
        // 1 s to 7.5 s under ten seconds of video: two whole repetitions and half of a third.
        assertEquals(3, items.size)
        assertEquals(500_000L, items.last().outUs - items.last().inUs)
        assertEquals(6_500_000L, items.sumOf { it.outUs - it.inUs })
    }

    @Test
    fun `a stop past the end of the video changes nothing`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0, endMs = 60_000)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 10_000)), audio = Audio(false, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(10_000), "file:///m.m4a" to probe(3_000)),
        )
        assertEquals(10_000_000L, plan.music!!.items.sumOf { it.outUs - it.inUs })
    }

    @Test
    fun `a track that starts late gets a leading gap and covers only the rest`() {
        val music = Music("file:///m.m4a", 4_000, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 10_000)), audio = Audio(false, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(10_000), "file:///m.m4a" to probe(3_000)),
        )
        val musicPlan = plan.music!!
        assertEquals(4_000_000L, musicPlan.leadGapUs)
        assertEquals(6_000_000L, musicPlan.items.sumOf { it.outUs - it.inUs })
    }

    @Test
    fun `a track starting past the end of the video is dropped`() {
        val music = Music("file:///m.m4a", 20_000, 0, 3_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 10_000)), audio = Audio(false, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(10_000), "file:///m.m4a" to probe(3_000)),
        )
        assertNull(plan.music)
    }

    /*
     * The fades belong to the window the music is heard in, not to its repetitions: every engine
     * draws `volume * clamp((t - start) / fadeIn) * clamp((stop - t) / fadeOut)` (ComposeMusic), so
     * a loop's seams play no part and a fade out reaches silence exactly where the music stops.
     */

    /** The music's gain at an output instant, from whichever repetition is playing then. */
    private fun musicGainAt(plan: RenderPlan, outputUs: Long, rate: Int = 48_000): Float {
        val music = plan.music!!
        var atUs = music.leadGapUs
        for (item in music.items) {
            val lenUs = item.lengthUs
            if (outputUs < atUs + lenUs) {
                return item.gain.getGainFactorAtSamplePosition((outputUs - atUs) * rate / 1_000_000, rate)
            }
            atUs += lenUs
        }
        error("nothing plays at $outputUs us")
    }

    private fun musicPlan(music: Music, videoMs: Long, trackMs: Long): RenderPlan = RenderPlan.build(
        spec(listOf(clip("a", outMs = videoMs)), audio = Audio(true, 1f, music, emptyList())),
        mapOf("file:///a.mp4" to probe(videoMs), "file:///m.m4a" to probe(trackMs)),
    )

    @Test
    fun `fades come up at the start and go down at the end, and nothing between moves`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 0.6f, loop = true, fadeInMs = 500, fadeOutMs = 400)
        val plan = musicPlan(music, videoMs = 9_000, trackMs = 3_000)
        assertEquals(3, plan.music!!.items.size)
        assertEquals(0f, musicGainAt(plan, 0), 1e-6f)
        assertEquals(0.3f, musicGainAt(plan, 250_000), 1e-3f)
        // Flat at the track's volume through every seam...
        for (us in listOf(500_000L, 2_999_000L, 3_000_000L, 6_000_000L, 8_600_000L)) {
            assertEquals("at $us us", 0.6f, musicGainAt(plan, us), 1e-4f)
        }
        // ...and down to silence at the end, without ever exceeding the chosen volume.
        assertEquals(0.3f, musicGainAt(plan, 8_800_000), 1e-3f)
        assertEquals(0f, musicGainAt(plan, 8_999_990), 1e-3f)
    }

    /*
     * WebKit reads a 12 s song as 11975 ms, which left a 60 s post five passes and a 125 ms sixth.
     * The fade out hung off that sixth alone and the music ended at 99% of its level.
     */
    @Test
    fun `a fade out longer than the last repetition starts in the ones before it`() {
        val music = Music("file:///m.m4a", 0, 0, 11_975, 1f, loop = true, fadeInMs = 0, fadeOutMs = 10_000)
        val plan = musicPlan(music, videoMs = 60_000, trackMs = 11_975)
        val items = plan.music!!.items
        assertEquals(6, items.size)
        assertEquals(125_000L, items.last().outUs - items.last().inUs)
        assertEquals(1f, musicGainAt(plan, 49_000_000), 1e-6f)
        assertEquals(0.5f, musicGainAt(plan, 55_000_000), 1e-3f)
        // Across the seam at 59.875 s the line carries on where it was.
        assertEquals(0.0126f, musicGainAt(plan, 59_874_000), 1e-3f)
        assertEquals(0.0125f, musicGainAt(plan, 59_875_000), 1e-3f)
        assertEquals(0f, musicGainAt(plan, 59_999_990), 1e-3f)
    }

    @Test
    fun `a stop just past a seam still fades all the way out`() {
        // A 4 s section stopped at 8.2 s: the last pass is 200 ms of a 1 s fade.
        val music = Music("file:///m.m4a", 0, 0, 4_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 1_000, endMs = 8_200)
        val plan = musicPlan(music, videoMs = 10_000, trackMs = 4_000)
        assertEquals(3, plan.music!!.items.size)
        assertEquals(1f, musicGainAt(plan, 7_000_000), 1e-6f)
        assertEquals(0.5f, musicGainAt(plan, 7_700_000), 1e-3f)
        assertEquals(0.1f, musicGainAt(plan, 8_100_000), 1e-3f)
        assertEquals(0f, musicGainAt(plan, 8_199_990), 1e-3f)
    }

    /*
     * A last repetition shorter than a frame is left off (see `planMusic`), so the music stops that
     * sliver early - and the fade out has to end there, where it really stops, not at the stop asked.
     */
    @Test
    fun `a fade out ends where the music really stops when a sliver of a repetition is left off`() {
        val music = Music("file:///m.m4a", 0, 0, 1_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 400, endMs = 2_010)
        val plan = musicPlan(music, videoMs = 3_000, trackMs = 1_000)
        val items = plan.music!!.items
        assertEquals(2, items.size)
        assertEquals(2_000_000L, items.sumOf { it.outUs - it.inUs })
        assertEquals(1f, musicGainAt(plan, 1_600_000), 1e-3f)
        assertEquals(0.5f, musicGainAt(plan, 1_800_000), 1e-3f)
        assertEquals(0f, musicGainAt(plan, 1_999_990), 1e-3f)
    }

    @Test
    fun `a fade in longer than the section runs on across its seams`() {
        val music = Music("file:///m.m4a", 0, 0, 800, 1f, loop = true, fadeInMs = 3_000, fadeOutMs = 0)
        val plan = musicPlan(music, videoMs = 6_000, trackMs = 800)
        assertEquals(1f / 6f, musicGainAt(plan, 500_000), 1e-3f)
        // Into the second pass at the level the line has reached, not back at the full level.
        assertEquals(0.5f, musicGainAt(plan, 1_500_000), 1e-3f)
        assertEquals(2.5f / 3f, musicGainAt(plan, 2_500_000), 1e-3f)
        assertEquals(1f, musicGainAt(plan, 4_000_000), 1e-6f)
    }

    @Test
    fun `overlapping fades multiply`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = false, fadeInMs = 2_000, fadeOutMs = 2_000)
        val plan = musicPlan(music, videoMs = 10_000, trackMs = 3_000)
        assertEquals(0.75f * 0.75f, musicGainAt(plan, 1_500_000), 1e-3f)
        assertEquals(0.5f, musicGainAt(plan, 1_000_000), 1e-3f)
        assertEquals(0.5f, musicGainAt(plan, 2_000_000), 1e-3f)
    }

    /*
     * The editor sends a sound it did not trim at its end as an `outMs` longer than any file, rather
     * than the page's measure of it (ComposeMusic.outMs), so the passes are the probe's length.
     */
    @Test
    fun `a sound not trimmed at its end loops at the length the probe reads`() {
        val music = Music("file:///m.m4a", 0, 0, 3_600_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 10_000)
        val plan = musicPlan(music, videoMs = 60_000, trackMs = 12_000)
        val items = plan.music!!.items
        assertEquals(5, items.size)
        assertTrue(items.all { it.outUs - it.inUs == 12_000_000L })
        assertEquals(0.5f, musicGainAt(plan, 55_000_000), 1e-3f)
        assertEquals(0f, musicGainAt(plan, 59_999_990), 1e-3f)
    }

    /*
     * With no probe nothing says where the loop would turn, so it is one pass to the stop: Media3
     * plays the file to its end and the rest is silence. Accepted and documented (planMusic): it
     * takes a file MediaMetadataRetriever cannot read.
     */
    @Test
    fun `a sound the probe could not read is laid as one pass to the stop`() {
        val music = Music("file:///m.m4a", 0, 0, 3_600_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 1_000)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 20_000)), audio = Audio(true, 1f, music, emptyList())),
            mapOf("file:///a.mp4" to probe(20_000)),
        )
        val items = plan.music!!.items
        assertEquals(1, items.size)
        assertEquals(20_000_000L, items.single().outUs - items.single().inUs)
        // Nothing says where the file ends, so it is decoded to its end, whatever that is.
        assertEquals(C.TIME_END_OF_SOURCE, items.single().decodeEndUs)
    }

    /*
     * THE TICK AT EVERY SEAM. Each pass of the 12 s test tone was clipped at 12.000 s, and Media3
     * checks a clip end against frame timestamps that run ahead of an AAC file's sound by its priming,
     * so the last frame was never decoded and played as 18.5 ms of silence on every seam. A pass that
     * runs to the end of its file is not clipped at its end at all now, and one cut short of it is
     * decoded past the cut; the builder then holds each to its length on the sample.
     */

    @Test
    fun `every pass lies where the one before it stops, from the leading gap to the stop`() {
        val music = Music("file:///m.m4a", 1_000, 0, 3_600_000, 0.8f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val plan = musicPlan(music, videoMs = 30_000, trackMs = 12_000)
        val musicPlan = plan.music!!
        val items = musicPlan.items
        assertEquals(3, items.size)
        assertEquals(musicPlan.leadGapUs, items.first().atUs)
        for (k in 1 until items.size) {
            assertEquals("pass $k", items[k - 1].atUs + (items[k - 1].outUs - items[k - 1].inUs), items[k].atUs)
        }
        val last = items.last()
        assertEquals(plan.totalUs, last.atUs + (last.outUs - last.inUs))
    }

    @Test
    fun `a pass that runs to the end of its file is not clipped at its end`() {
        val music = Music("file:///m.m4a", 0, 0, 3_600_000, 0.8f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val items = musicPlan(music, videoMs = 24_000, trackMs = 12_000).music!!.items
        assertEquals(2, items.size)
        for (item in items) {
            assertEquals(0L, item.inUs)
            assertEquals(12_000_000L, item.outUs)
            assertEquals(C.TIME_END_OF_SOURCE, item.decodeEndUs)
        }
        assertEquals(listOf(0L, 12_000_000L), items.map { it.atUs })
    }

    @Test
    fun `a pass cut short of its file is decoded past its cut`() {
        val music = Music("file:///m.m4a", 0, 0, 3_600_000, 0.8f, loop = true, fadeInMs = 0, fadeOutMs = 3_000)
        val items = musicPlan(music, videoMs = 30_000, trackMs = 12_000).music!!.items
        // Two whole passes and six seconds of a third: the video cut it.
        assertEquals(3, items.size)
        assertEquals(C.TIME_END_OF_SOURCE, items[0].decodeEndUs)
        assertEquals(C.TIME_END_OF_SOURCE, items[1].decodeEndUs)
        assertEquals(6_000_000L, items[2].outUs)
        assertEquals(6_000_000L + RenderPlan.DECODE_PAST_US, items[2].decodeEndUs)
    }

    @Test
    fun `a section trimmed inside its file is decoded past its end, unless that reaches the file's end`() {
        val inside = Music("file:///m.m4a", 0, 2_000, 5_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val insideItems = musicPlan(inside, videoMs = 9_000, trackMs = 12_000).music!!.items
        assertEquals(3, insideItems.size)
        for (item in insideItems) {
            assertEquals(2_000_000L, item.inUs)
            assertEquals(5_000_000L, item.outUs)
            assertEquals(5_000_000L + RenderPlan.DECODE_PAST_US, item.decodeEndUs)
        }
        // Trimmed a fraction of a second short of the end: the room past the trim reaches the end of
        // the file anyway, and there the decoder's own trim of the padding is worth having.
        val nearEnd = Music("file:///m.m4a", 0, 0, 11_800, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val nearEndItems = musicPlan(nearEnd, videoMs = 20_000, trackMs = 12_000).music!!.items
        assertEquals(C.TIME_END_OF_SOURCE, nearEndItems[0].decodeEndUs)
        assertEquals(11_800_000L, nearEndItems[0].outUs)
    }

    /** A 12 s ffmpeg AAC at 48 kHz as the probe reads it: a frame every 1024 samples, 1024 of priming. */
    private val aacFrames = AudioFrames(LongArray(563) { it * 1_024L * 1_000_000L / 48_000L }, primingUs = 21_333L)

    @Test
    fun `a section trimmed inside its file is decoded from a whole frame ahead of it, the rest skipped`() {
        val inside = Music("file:///m.m4a", 0, 2_000, 5_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 9_000)), audio = Audio(true, 1f, inside, emptyList())),
            mapOf("file:///a.mp4" to probe(9_000), "file:///m.m4a" to probe(12_000).copy(audioFrames = aacFrames)),
        )
        for (item in plan.music!!.items) {
            // The frames are stamped the priming ahead of the sound, so 2 s of it is 2.021 s on them;
            // a tenth of a second and three frames before that is the frame at 1.920 s, the 90th.
            assertEquals(2_000_000L, item.inUs)
            assertEquals(1_920_000L, item.decodeFromUs)
            assertEquals(101_333L, item.skipUs)
            // Decoded past the end like any section cut short of its file, the priming counted in.
            assertEquals(5_000_000L + 21_333L + RenderPlan.DECODE_PAST_US, item.decodeEndUs)
        }
        // A file nobody read the frames of is decoded from the section's start, as it always was.
        for (item in musicPlan(inside, videoMs = 9_000, trackMs = 12_000).music!!.items) {
            assertEquals(item.inUs, item.decodeFromUs)
            assertEquals(0L, item.skipUs)
        }
    }

    /*
     * Music at a speed. The section is still a stretch of the FILE - inUs..outUs, and the phase a place
     * in it - while every length a pass is laid at is on the OUTPUT: the file's divided by the speed.
     * The builder hands Media3 the speed per pass, and holds each pass to `lengthUs` on the sample.
     */

    @Test
    fun `a sped-up loop lays each pass at its section divided by the speed`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0, speed = 2f)
        val items = musicPlan(music, videoMs = 10_000, trackMs = 3_000).music!!.items
        // A three-second section at 2x is 1.5 s a pass: six whole passes, and one second of a seventh.
        assertEquals(7, items.size)
        assertEquals(List(6) { 1_500_000L } + 1_000_000L, items.map { it.lengthUs })
        assertEquals(List(6) { 3_000_000L } + 2_000_000L, items.map { it.outUs - it.inUs })
        for (k in 1 until items.size) assertEquals("pass $k", items[k - 1].atUs + items[k - 1].lengthUs, items[k].atUs)
        assertEquals(10_000_000L, items.last().atUs + items.last().lengthUs)
        assertTrue(items.all { it.speed == 2f })
    }

    @Test
    fun `a slowed sound played once runs for its section divided by the speed`() {
        val music = Music("file:///m.m4a", 500, 0, 3_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0, speed = 0.5f)
        val items = musicPlan(music, videoMs = 10_000, trackMs = 3_000).music!!.items
        assertEquals(1, items.size)
        assertEquals(500_000L, items[0].atUs)
        assertEquals(6_000_000L, items[0].lengthUs)
        assertEquals(0L, items[0].inUs)
        assertEquals(3_000_000L, items[0].outUs)
    }

    @Test
    fun `a sped-up sound's phase is a place in its file`() {
        val music = Music("file:///m.m4a", 0, 0, 4_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0, phaseMs = 1_000, speed = 2f)
        val items = musicPlan(music, videoMs = 5_000, trackMs = 4_000).music!!.items
        // Three seconds of file left in the first pass is 1.5 s of output, then 2 s passes to the end.
        assertEquals(listOf(1_000_000L, 0L, 0L), items.map { it.inUs })
        assertEquals(listOf(4_000_000L, 4_000_000L, 3_000_000L), items.map { it.outUs })
        assertEquals(listOf(0L, 1_500_000L, 3_500_000L), items.map { it.atUs })
        assertEquals(listOf(1_500_000L, 2_000_000L, 1_500_000L), items.map { it.lengthUs })
    }

    @Test
    fun `a sped-up sound's fades are counted on the output`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 1_000, speed = 2f)
        val plan = musicPlan(music, videoMs = 4_000, trackMs = 3_000)
        // Heard to 4 s, so the fade out runs 3 s..4 s of the post, whichever pass that falls in.
        assertEquals(1f, musicGainAt(plan, 2_900_000L), 1e-3f)
        assertEquals(0.5f, musicGainAt(plan, 3_500_000L), 1e-3f)
    }

    @Test
    fun `a sound at 1x is laid exactly as before`() {
        val plain = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 0)
        val items = musicPlan(plain, videoMs = 10_000, trackMs = 3_000).music!!.items
        assertTrue(items.all { it.speed == 1f && it.lengthUs == it.outUs - it.inUs })
    }

    @Test
    fun `every pass of a sound carries its effect, and changes nothing else about the plan`() {
        val effect = SoundEffect(true, listOf(SoundOp.Gain(-4.0)))
        val plain = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 500, speed = 1.5f)
        val treated = musicPlan(plain.copy(effect = effect), videoMs = 10_000, trackMs = 3_000).music!!.items
        val untreated = musicPlan(plain, videoMs = 10_000, trackMs = 3_000).music!!.items
        assertTrue(treated.size > 1)
        assertTrue(treated.all { it.effect == effect })
        assertTrue(untreated.all { it.effect == null })
        // Laid exactly as the sound with none: a gain has no equality of its own, so the times stand for it.
        val laid = { items: List<RenderPlan.MusicItem> -> items.map { listOf(it.inUs, it.outUs, it.atUs, it.decodeEndUs, it.lengthUs) } }
        assertEquals(laid(untreated), laid(treated))
        assertEquals(musicGainAt(musicPlan(plain, videoMs = 10_000, trackMs = 3_000), 9_800_000L), musicGainAt(musicPlan(plain.copy(effect = effect), videoMs = 10_000, trackMs = 3_000), 9_800_000L), 1e-6f)
    }

    /*
     * A sound played as a record plays it: only the samples differ, so the plan lays every pass where
     * the stretch that keeps its pitch would have, for as long, and hands the builder the one flag.
     */
    @Test
    fun `every pass of a varispeed sound carries it, and is laid exactly as one that keeps its pitch`() {
        val kept = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = true, fadeInMs = 0, fadeOutMs = 500, speed = 0.8f)
        val record = musicPlan(kept.copy(varispeed = true), videoMs = 10_000, trackMs = 3_000).music!!.items
        val stretched = musicPlan(kept, videoMs = 10_000, trackMs = 3_000).music!!.items
        assertTrue(record.size > 1)
        assertTrue(record.all { it.varispeed && it.speed == 0.8f })
        assertTrue(stretched.none { it.varispeed })
        val laid = { items: List<RenderPlan.MusicItem> -> items.map { listOf(it.inUs, it.outUs, it.atUs, it.decodeEndUs, it.lengthUs) } }
        assertEquals(laid(stretched), laid(record))
        assertEquals(musicGainAt(musicPlan(kept, videoMs = 10_000, trackMs = 3_000), 9_800_000L), musicGainAt(musicPlan(kept.copy(varispeed = true), videoMs = 10_000, trackMs = 3_000), 9_800_000L), 1e-6f)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `voiceovers are spaced by gaps and clipped to the end of the video`() {
        val takes = listOf(
            Voiceover("file:///v2.m4a", 5_000, 2_000, 1f),
            Voiceover("file:///v1.m4a", 1_000, 1_500, 0.8f),
        )
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 6_000)), audio = Audio(false, 1f, null, takes)),
            mapOf(
                "file:///a.mp4" to probe(6_000),
                "file:///v1.m4a" to probe(1_500),
                "file:///v2.m4a" to probe(2_000),
            ),
        )
        val items = plan.voice!!.items
        // Sorted by start time whatever order they arrived in.
        assertEquals(2, items.size)
        assertEquals("file:///v1.m4a", items[0].uri)
        assertEquals(1_000_000L, items[0].gapBeforeUs)
        assertEquals(1_500_000L, items[0].clipEndUs)
        // The whole of the first take plays, so it is decoded to the end of its file: clipped at its
        // own length, it lost its last frame to the priming and ended on silence.
        assertEquals(C.TIME_END_OF_SOURCE, items[0].decodeEndUs)
        // Second take starts at 5 s, i.e. 2.5 s after the first one ended.
        assertEquals(2_500_000L, items[1].gapBeforeUs)
        // ...and is cut at the six-second mark rather than running past the video, decoded past the
        // cut so that the builder holds it there on the sample.
        assertEquals(1_000_000L, items[1].clipEndUs)
        assertEquals(1_000_000L + RenderPlan.DECODE_PAST_US, items[1].decodeEndUs)
    }

    @Test
    fun `an overlapping take is skipped rather than shifted`() {
        val takes = listOf(
            Voiceover("file:///v1.m4a", 0, 3_000, 1f),
            Voiceover("file:///v2.m4a", 1_000, 1_000, 1f),
        )
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 6_000)), audio = Audio(false, 1f, null, takes)),
            mapOf(
                "file:///a.mp4" to probe(6_000),
                "file:///v1.m4a" to probe(3_000),
                "file:///v2.m4a" to probe(1_000),
            ),
        )
        assertEquals(1, plan.voice!!.items.size)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `the poster time never lands past the end`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 2_000)), posterAtMs = 9_999),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertTrue(plan.posterAtUs < plan.totalUs)
    }

    @Test
    fun `an empty filter list means no colour matrix`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a"))),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertNull(plan.colorMatrix)
    }

    @Test
    fun `extra audio sequences are counted`() {
        val music = Music("file:///m.m4a", 0, 0, 3_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val takes = listOf(Voiceover("file:///v.m4a", 0, 1_000, 1f))
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 6_000)), audio = Audio(false, 1f, music, takes)),
            mapOf(
                "file:///a.mp4" to probe(6_000),
                "file:///m.m4a" to probe(3_000),
                "file:///v.m4a" to probe(1_000),
            ),
        )
        assertEquals(2, plan.extraAudioSequences)
    }

    @Test
    fun `audio effect windows are carried into the plan, but one that starts after the post has ended`() {
        val gain = SoundEffect(false, listOf(SoundOp.Gain(-6.0)))
        val windows = listOf(
            AudioEffectWindow(100.0, 900.0, 1.0, gain),
            AudioEffectWindow(1_999.5, 9_000.0, 0.8, null),
            AudioEffectWindow(2_000.0, 3_000.0, 1.0, gain),
        )
        val plan = RenderPlan.build(
            spec(listOf(clip("a")), audio = Audio(false, 1f, null, emptyList(), effects = windows)),
            mapOf("file:///a.mp4" to probe(2_000)),
        )
        assertEquals(windows.take(2), plan.audioEffects)
        // The clip's own sound already runs to the end of the post: there is nothing to lay under it.
        assertFalse(plan.silenceToEnd)
        assertEquals(0, plan.extraAudioSequences)
    }

    @Test
    fun `silence under windows is counted with the other audio sequences`() {
        val music = Music("file:///m.m4a", 0, 0, 1_000, 1f, loop = false, fadeInMs = 0, fadeOutMs = 0)
        val windows = listOf(AudioEffectWindow(1_500.0, 1_800.0, 0.8, null))
        val plan = RenderPlan.build(
            spec(listOf(clip("a", muted = true)), audio = Audio(false, 1f, music, emptyList(), effects = windows)),
            mapOf("file:///a.mp4" to probe(2_000), "file:///m.m4a" to probe(1_000)),
        )
        assertTrue(plan.silenceToEnd)
        assertEquals(2, plan.extraAudioSequences)
    }

    @Test
    fun `reweight is monotone and exact at the ends`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 1_000), clip("b", outMs = 9_000))),
            mapOf("file:///a.mp4" to probe(10_000), "file:///b.mp4" to probe(10_000)),
        )
        assertEquals(0f, plan.reweight(0), 1e-6f)
        var previous = 0f
        for (percent in 0..100) {
            val value = plan.reweight(percent)
            assertTrue("reweight went backwards at $percent", value >= previous - 1e-6f)
            previous = value
        }
        // Halfway through Transformer's item-count weighting is the boundary between the two clips,
        // which is one second into a ten-second timeline - not the halfway point.
        assertEquals(0.1f, plan.reweight(50), 1e-3f)
    }

    @Test
    fun `a single clip reweights straight through`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 4_000))),
            mapOf("file:///a.mp4" to probe(4_000)),
        )
        assertEquals(0.42f, plan.reweight(42), 1e-6f)
    }

    /* ------------------------------------------------------------------------------------- */

    @Test
    fun `a full volume ramp with no fades is reported as unity so the processor can skip it`() {
        val gain = RampGainProvider(level = 1f)
        assertEquals(C.TIME_END_OF_SOURCE, gain.isUnityUntil(0, 48_000))
        assertTrue(gain.isNoOp())
    }

    @Test
    fun `a reduced level is never unity`() {
        val gain = RampGainProvider(level = 0.5f)
        assertEquals(C.TIME_UNSET, gain.isUnityUntil(0, 48_000))
        assertEquals(0.5f, gain.getGainFactorAtSamplePosition(0, 48_000), 1e-6f)
        assertFalse(gain.isNoOp())
    }

    @Test
    fun `a fade in ramps from zero to the level and never past it`() {
        val gain = RampGainProvider(level = 0.6f, fadeInUs = 1_000_000)
        assertEquals(0f, gain.getGainFactorAtSamplePosition(0, 48_000), 1e-6f)
        assertEquals(0.3f, gain.getGainFactorAtSamplePosition(24_000, 48_000), 1e-3f)
        assertEquals(0.6f, gain.getGainFactorAtSamplePosition(48_000, 48_000), 1e-6f)
        assertEquals(0.6f, gain.getGainFactorAtSamplePosition(96_000, 48_000), 1e-6f)
    }

    @Test
    fun `a fade out reaches silence at the end of its window`() {
        val gain = RampGainProvider(
            level = 1f,
            fadeOutStartUs = 1_000_000,
            fadeOutUs = 1_000_000,
        )
        assertEquals(1f, gain.getGainFactorAtSamplePosition(0, 48_000), 1e-6f)
        assertEquals(0.5f, gain.getGainFactorAtSamplePosition(72_000, 48_000), 1e-3f)
        assertEquals(0f, gain.getGainFactorAtSamplePosition(96_000, 48_000), 1e-6f)
        // Unity right up to the moment the fade starts, and not after.
        assertEquals(48_000L, gain.isUnityUntil(0, 48_000))
        assertEquals(C.TIME_UNSET, gain.isUnityUntil(72_000, 48_000))
    }

    /* ------------------------------------------------------------------------------------- */

    /*
     * The tail: the post running on past its base track, where the picture is black. It is what
     * makes a layer placeable anywhere rather than only where the footage underneath already
     * reaches, and `baseUs` is what tells the builder how much black to pad the base with.
     */

    @Test
    fun `a duration past the clips lengthens the output and leaves the base where it was`() {
        val plan = RenderPlan.build(
            spec(listOf(clip("a", outMs = 1000)), durationMs = 4000),
            mapOf("file:///a.mp4" to probe(10_000)),
        )

        assertEquals(4_000_000L, plan.totalUs)
        assertEquals(1_000_000L, plan.baseUs)
    }

    @Test
    fun `a duration the clips already cover asks for nothing`() {
        val probes = mapOf("file:///a.mp4" to probe(10_000))

        // 0, absent, and anything at or below the base track all say the same thing. A floor UNDER
        // what was planned would be a base track cut off by a key that only ever asks for more.
        assertEquals(1_000_000L, RenderPlan.build(spec(listOf(clip("a", outMs = 1000))), probes).totalUs)
        assertEquals(
            1_000_000L,
            RenderPlan.build(spec(listOf(clip("a", outMs = 1000)), durationMs = 500), probes).totalUs,
        )
    }

    @Test
    fun `a layer laid in the tail survives the plan`() {
        // Before the key existed this layer started past the end of the output and was planned away.
        val track = track(listOf(clip("b", outMs = 1000)), startMs = 2000)
        val probes = mapOf("file:///a.mp4" to probe(10_000), "file:///b.mp4" to probe(10_000))

        val plan = RenderPlan.build(spec(listOf(clip("a", outMs = 1000)), tracks = listOf(track), durationMs = 4000), probes)

        assertEquals(1, plan.tracks.size)
        assertEquals(2_000_000L, plan.tracks[0].startUs)
    }

    /* ------------------------------------------------------------------------------------- */
    /* Transitions                                                                             */
    /* ------------------------------------------------------------------------------------- */

    /** A dissolve out of [from], which is the outgoing clip's tail exactly as the editor lowers it. */
    private fun dissolve(from: Clip) = Transition(
        kind = "dissolve",
        from = from,
        mask = null,
        fromTint = null,
        toTint = null,
        curves = TransitionCurves(floatArrayOf(0f, 0.5f, 1f), null, null, null),
    )

    /**
     * Clip `a` gave up its last half second to a transition into `b`: it arrives stopping at 1.5 s,
     * and the tail is `a` from 1.5 s to 2 s. The post is 3.5 s long - already, before any plan.
     */
    private fun lowered(
        tail: Clip = clip("a", inMs = 1_500, outMs = 2_000),
        incoming: Clip = clip("b", outMs = 2_000),
    ) = spec(listOf(clip("a", outMs = 1_500), incoming.copy(transitionIn = dissolve(tail))))

    private val tenSeconds = mapOf("file:///a.mp4" to probe(10_000), "file:///b.mp4" to probe(10_000))

    @Test
    fun `a tail is laid under the incoming clip, starting where it starts`() {
        val plan = RenderPlan.build(lowered(), tenSeconds)
        assertEquals(1, plan.tails.size)
        val tail = plan.tails[0]
        assertEquals(1, tail.index)
        // Where the incoming clip starts, which the lowering already put there: nothing moves.
        assertEquals(plan.prefixOutUs[1], tail.startUs)
        assertEquals(1_500_000L, tail.startUs)
        assertEquals(500_000L, tail.durUs)
        assertEquals(2_000_000L, tail.endUs)
        // The item starts a tenth of a second early, on the footage the base is still showing.
        assertEquals(100_000L, tail.leadUs)
        assertEquals(1_400_000L, tail.itemStartUs)
        assertEquals(1_400_000L, tail.clip.inUs)
        assertEquals(2_000_000L, tail.clip.outUs)
        assertEquals(tail.leadUs + tail.durUs, tail.clip.outDurUs)
        assertEquals("dissolve", tail.transition.kind)
        // The post is as long as the lowered base, with no arithmetic for the overlap here.
        assertEquals(3_500_000L, plan.totalUs)
    }

    @Test
    fun `a tail is floored exactly like a clip, so the window and the item are one number`() {
        // 2 ms of source at 3x is 666.67 us, and Media3 floors it; so do the item and the window.
        // Sped differently from the clip it follows, it is not that clip carried on: no lead.
        val tail = clip("a", inMs = 1_500, outMs = 1_502, speed = 3f)
        val plan = RenderPlan.build(lowered(tail = tail), tenSeconds)
        assertEquals(666L, plan.tails[0].durUs)
        assertEquals(0L, plan.tails[0].leadUs)
        assertEquals(plan.tails[0].clip.outDurUs, plan.tails[0].durUs)
    }

    @Test
    fun `a sped tail takes its lead through its speed, and still ends on the window's end`() {
        val outgoing = clip("a", outMs = 1_500, speed = 2f)
        val tail = clip("a", inMs = 1_500, outMs = 2_000, speed = 2f)
        val spec = spec(listOf(outgoing, clip("b").copy(transitionIn = dissolve(tail))))
        val planned = RenderPlan.build(spec, tenSeconds).tails[0]
        assertEquals(750_000L, planned.startUs)
        assertEquals(250_000L, planned.durUs)
        // A tenth of a second of output is a fifth of a second of source at 2x.
        assertEquals(100_000L, planned.leadUs)
        assertEquals(1_300_000L, planned.clip.inUs)
        assertEquals(planned.endUs, planned.itemStartUs + planned.clip.outDurUs)
    }

    @Test
    fun `two windows that meet share the stretch where they meet, the earlier item cut to make room`() {
        // `b` is all transition: its first half is the window in from `a`, its second half went
        // to `c`. The two windows meet, so the second tail's lead has no free room at all - and
        // without one, the first tail's last frame would be the one paired with the second
        // window's first. So the second tail borrows 50 ms from the end of the first tail's item.
        val a = clip("a", outMs = 1_000)
        val b = clip("b", outMs = 500).copy(transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_500)))
        val c = clip("c").copy(transitionIn = dissolve(clip("b", inMs = 500, outMs = 1_000)))
        val plan = RenderPlan.build(spec(listOf(a, b, c)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
        val (first, second) = plan.tails
        // Neither window moves: the borrow is in the items, not in the transitions.
        assertEquals(1_000_000L, first.startUs)
        assertEquals(500_000L, first.durUs)
        assertEquals(1_500_000L, first.endUs)
        assertEquals(1_500_000L, second.startUs)
        // The second tail leads with the last 50 ms of `b`'s own base copy...
        assertEquals(50_000L, second.leadUs)
        assertEquals(1_450_000L, second.itemStartUs)
        assertEquals(450_000L, second.clip.inUs)
        // ...and the first item stops exactly there, its source cut to match, its lead untouched.
        assertEquals(1_450_000L, first.itemEndUs)
        assertEquals(1_450_000L, first.clip.outUs)
        assertEquals(900_000L, first.itemStartUs)
        assertEquals(550_000L, first.clip.outDurUs)
        // The gate hands the stretch to the second tail, and nothing is ever left uncovered.
        assertEquals(first, plan.tailAt(1_449_999L))
        assertEquals(second, plan.tailAt(1_450_000L))

        // With 40 ms free between the windows, 10 ms more are borrowed to make the lead 50.
        val roomy = clip("b", outMs = 540).copy(transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_500)))
        val c2 = clip("c").copy(transitionIn = dissolve(clip("b", inMs = 540, outMs = 1_000)))
        val plan2 = RenderPlan.build(spec(listOf(a, roomy, c2)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
        assertEquals(50_000L, plan2.tails[1].leadUs)
        assertEquals(1_490_000L, plan2.tails[1].itemStartUs)
        assertEquals(plan2.tails[1].itemStartUs, plan2.tails[0].itemEndUs)

        // With 50 ms free or more, nothing is borrowed: the lead is the room there is, up to 100.
        val free = clip("b", outMs = 560).copy(transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_500)))
        val c3 = clip("c").copy(transitionIn = dissolve(clip("b", inMs = 560, outMs = 1_000)))
        val plan3 = RenderPlan.build(spec(listOf(a, free, c3)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
        assertEquals(60_000L, plan3.tails[1].leadUs)
        assertEquals(plan3.tails[0].endUs, plan3.tails[0].itemEndUs)
        assertEquals(plan3.tails[0].endUs, plan3.tails[1].itemStartUs)
    }

    @Test
    fun `a short window lends at most a quarter of itself`() {
        // A 100 ms window can spare 25 ms: the lead after it is shorter than it would like, and
        // the window before it keeps three quarters of its outgoing side.
        val a = clip("a", outMs = 1_000)
        val b = clip("b", outMs = 100).copy(transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_100)))
        val c = clip("c").copy(transitionIn = dissolve(clip("b", inMs = 100, outMs = 200)))
        val plan = RenderPlan.build(spec(listOf(a, b, c)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
        assertEquals(100_000L, plan.tails[0].durUs)
        assertEquals(25_000L, plan.tails[1].leadUs)
        assertEquals(1_075_000L, plan.tails[0].itemEndUs)
        assertEquals(plan.tails[0].itemEndUs, plan.tails[1].itemStartUs)
    }

    @Test
    fun `a tail that cannot lead borrows nothing`() {
        // `c`'s tail is sped differently from the base's copy of `b`, so it is not `b` carried on
        // and takes no lead; the first item then keeps its whole window.
        val a = clip("a", outMs = 1_000)
        val b = clip("b", outMs = 500).copy(transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_500)))
        val c = clip("c").copy(transitionIn = dissolve(clip("b", inMs = 500, outMs = 1_000, speed = 2f)))
        val plan = RenderPlan.build(spec(listOf(a, b, c)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
        assertEquals(0L, plan.tails[1].leadUs)
        assertEquals(plan.tails[0].endUs, plan.tails[0].itemEndUs)
    }

    @Test
    fun `a borrowed end lands on the microsecond whatever the speed, and never past the next lead`() {
        // At speed the cut is exact; slowed, an item can only end on every few microseconds, and
        // it stops short of the next lead rather than running into it.
        for (speed in listOf(0.25f, 0.3f, 0.5f, 1f, 1.5f, 3f, 4f)) {
            val a = clip("a", outMs = 1_000, speed = speed)
            val b = clip("b", outMs = 500).copy(
                transitionIn = dissolve(clip("a", inMs = 1_000, outMs = 1_000 + (500 * speed).toLong(), speed = speed)),
            )
            val c = clip("c").copy(transitionIn = dissolve(clip("b", inMs = 500, outMs = 1_000)))
            val plan = RenderPlan.build(spec(listOf(a, b, c)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
            val (first, second) = plan.tails
            val message = "speed $speed"
            assertTrue(message, first.itemEndUs <= second.itemStartUs)
            assertTrue(message, second.itemStartUs - first.itemEndUs < 4L)
            if (speed >= 1f) assertEquals(message, second.itemStartUs, first.itemEndUs)
            // The item is what Media3 will measure: its floored length, off its own trim.
            assertEquals(message, floor((first.clip.outUs - first.clip.inUs) / speed.toDouble()).toLong(), first.clip.outDurUs)
            assertTrue(message, first.itemEndUs > first.startUs)
        }
    }

    @Test
    fun `a lead is only as long as the footage the outgoing clip really has`() {
        // The base's copy of `a` is only 50 ms long, so that is all there is to lead with, although
        // the timeline has a whole second of room before it.
        val short = spec(
            listOf(
                clip("z", outMs = 1_000),
                clip("a", inMs = 1_450, outMs = 1_500),
                clip("b").copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000))),
            ),
        )
        val tail = RenderPlan.build(short, tenSeconds + ("file:///z.mp4" to probe(10_000))).tails[0]
        assertEquals(1_050_000L, tail.startUs)
        assertEquals(50_000L, tail.leadUs)
        assertEquals(1_450_000L, tail.clip.inUs)
    }

    @Test
    fun `a tail that is not the outgoing clip carried on gets no lead`() {
        // Another file, another framing, or a base copy that stops somewhere else: footage laid
        // under the base would then be a picture the base is NOT showing, which could be seen.
        val otherFile = clip("z", inMs = 1_500, outMs = 2_000)
        val otherFrame = clip("a", inMs = 1_500, outMs = 2_000, rect = place(0f, 0f, 1f, 0.5f))
        val elsewhere = clip("a", inMs = 1_600, outMs = 2_000)
        for (tail in listOf(otherFile, otherFrame, elsewhere)) {
            val plan = RenderPlan.build(lowered(tail = tail), tenSeconds + ("file:///z.mp4" to probe(10_000)))
            assertEquals(tail.toString(), 0L, plan.tails[0].leadUs)
        }
    }

    @Test
    fun `a tail is planned like its clip - its trim clamped, its sound and framing kept`() {
        // The file is shorter than the manifest thought, so the probe clamps the tail's end.
        val short = mapOf("file:///a.mp4" to probe(1_800), "file:///b.mp4" to probe(10_000))
        val clamped = RenderPlan.build(lowered(), short).tails[0]
        assertEquals(1_800_000L, clamped.clip.outUs)
        assertEquals(300_000L, clamped.durUs)

        val quiet = clip("a", inMs = 1_500, outMs = 2_000, volume = 0.5f, rect = place(0f, 0f, 1f, 0.5f))
        val tail = RenderPlan.build(lowered(tail = quiet), tenSeconds).tails[0]
        assertEquals(0.5f, tail.clip.gain, 1e-6f)
        assertTrue(tail.clip.reframed)
        val muted = RenderPlan.build(lowered(tail = quiet.copy(muted = true)), tenSeconds).tails[0]
        assertTrue(muted.clip.removeAudio)
    }

    @Test
    fun `a tail never outlasts the clip it runs under`() {
        // The incoming clip's file turned out to hold only 300 ms, so the window cannot be 500.
        val probes = mapOf("file:///a.mp4" to probe(10_000), "file:///b.mp4" to probe(300))
        val tail = RenderPlan.build(lowered(), probes).tails[0]
        assertEquals(300_000L, tail.durUs)
        // Cut at the end, so the window still opens on the frame the outgoing clip stopped on.
        assertEquals(1_800_000L, tail.clip.outUs)
        assertEquals(1_500_000L - tail.leadUs, tail.clip.inUs)
        assertEquals(plan(probes).clips[1].outDurUs, tail.durUs)
    }

    private fun plan(probes: Map<String, ProbedInput>) = RenderPlan.build(lowered(), probes)

    @Test
    fun `a tail that starts past the end of its file is dropped, leaving a cut`() {
        // A trim that starts past the end of the file fails the whole export in Media3.
        val probes = mapOf("file:///a.mp4" to probe(1_400), "file:///b.mp4" to probe(10_000))
        assertTrue(RenderPlan.build(lowered(), probes).tails.isEmpty())
    }

    @Test
    fun `the first clip is never asked for a transition`() {
        // The parser never gives it one; a direct caller that does is ignored rather than obeyed.
        val first = clip("a", outMs = 1_500).copy(transitionIn = dissolve(clip("z", inMs = 0, outMs = 500)))
        val plan = RenderPlan.build(spec(listOf(first, clip("b"))), tenSeconds)
        assertTrue(plan.tails.isEmpty())
    }

    @Test
    fun `tails sit in timeline order and never overlap`() {
        val a = clip("a", outMs = 1_500)
        val b = clip("b", outMs = 1_700).copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000)))
        val c = clip("c", outMs = 2_000).copy(transitionIn = dissolve(clip("b", inMs = 1_700, outMs = 2_000)))
        val probes = tenSeconds + ("file:///c.mp4" to probe(10_000))
        val plan = RenderPlan.build(spec(listOf(a, b, c)), probes)
        assertEquals(listOf(1, 2), plan.tails.map { it.index })
        assertEquals(1_500_000L, plan.tails[0].startUs)
        assertEquals(3_200_000L, plan.tails[1].startUs)
        // Lead included: one extra sequence holds them all.
        assertTrue(plan.tails[0].endUs <= plan.tails[1].itemStartUs)
    }

    @Test
    fun `a post with a transition is never a single sequence`() {
        // The tails are a sequence of their own, so Transformer's own progress stops being invertible.
        val silent = mapOf("file:///a.mp4" to probe(10_000, hasAudio = false), "file:///b.mp4" to probe(10_000, hasAudio = false))
        assertFalse(RenderPlan.build(lowered(), silent).singleSequence)
        val cut = spec(listOf(clip("a", outMs = 1_500), clip("b")))
        assertTrue(RenderPlan.build(cut, silent).singleSequence)
        assertTrue(RenderPlan.build(cut, silent).tails.isEmpty())
        // Nor is a post whose clips have sound, transitions or none: that sound is a sequence too.
        assertFalse(RenderPlan.build(cut, tenSeconds).singleSequence)
    }

    @Test
    fun `progress runs from 0 to 1 across the window and holds either side of it`() {
        val tail = RenderPlan.build(lowered(), tenSeconds).tails[0]
        assertEquals(0.0, RenderPlan.progress(tail, 0L), 0.0)
        assertEquals(0.0, RenderPlan.progress(tail, 1_500_000L), 0.0)
        assertEquals(0.25, RenderPlan.progress(tail, 1_625_000L), 1e-12)
        assertEquals(0.5, RenderPlan.progress(tail, 1_750_000L), 1e-12)
        assertEquals(1.0, RenderPlan.progress(tail, 2_000_000L), 0.0)
        assertEquals(1.0, RenderPlan.progress(tail, 9_000_000L), 0.0)
    }

    @Test
    fun `the tail playing at a timestamp is found, lead included, and none between them`() {
        val a = clip("a", outMs = 1_500)
        val b = clip("b", outMs = 1_700).copy(transitionIn = dissolve(clip("a", inMs = 1_500, outMs = 2_000)))
        val c = clip("c", outMs = 2_000).copy(transitionIn = dissolve(clip("b", inMs = 1_700, outMs = 2_000)))
        val plan = RenderPlan.build(spec(listOf(a, b, c)), tenSeconds + ("file:///c.mp4" to probe(10_000)))
        assertNull(plan.tailAt(0L))
        assertNull(plan.tailAt(1_399_999L))
        // The lead is part of the item, so its frames are drawn - under the base's identical ones.
        assertEquals(1, plan.tailAt(1_400_000L)?.index)
        assertEquals(1, plan.tailAt(1_500_000L)?.index)
        assertEquals(1, plan.tailAt(1_999_999L)?.index)
        // The window's end belongs to the incoming clip alone.
        assertNull(plan.tailAt(2_000_000L))
        assertNull(plan.tailAt(3_099_999L))
        assertEquals(2, plan.tailAt(3_100_000L)?.index)
        assertNull(plan.tailAt(3_500_000L))
        assertNull(plan.tailAt(Long.MAX_VALUE))
    }

    @Test
    fun `a tail's lead is silent, and its sound fades out across the window after it`() {
        // 100 ms of lead, then 500 ms of window, at 48 kHz: the base is still playing the lead's
        // sound, so the tail only starts to be heard where the base's copy stops.
        val gain = RampGainProvider(level = 1f, fadeOutStartUs = 100_000, fadeOutUs = 500_000, silentUntilUs = 100_000)
        assertEquals(0f, gain.getGainFactorAtSamplePosition(0, 48_000), 0f)
        assertEquals(0f, gain.getGainFactorAtSamplePosition(4_799, 48_000), 0f)
        assertEquals(1f, gain.getGainFactorAtSamplePosition(4_800, 48_000), 1e-6f)
        assertEquals(0.5f, gain.getGainFactorAtSamplePosition(16_800, 48_000), 1e-3f)
        assertEquals(0f, gain.getGainFactorAtSamplePosition(28_800, 48_000), 1e-6f)
        assertEquals(C.TIME_UNSET, gain.isUnityUntil(0, 48_000))
        assertFalse(gain.isNoOp())
        // And nothing changes for a provider that asks for no silence.
        assertTrue(RampGainProvider(level = 1f).isNoOp())
    }
}
