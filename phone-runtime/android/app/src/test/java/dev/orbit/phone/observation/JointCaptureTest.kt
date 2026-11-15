package dev.orbit.phone.observation

import dev.orbit.phone.device.WindowIdentity
import dev.orbit.phone.screenshot.*
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class JointCaptureTest {
    private val screen = ScreenGeometry(144, 256, 0)
    private val window = WindowIdentity(1, "test", screen)
    private fun uptime() = System.nanoTime() / 1_000_000
    private fun tree(text: String = "same", offset: Int = 0): Observation {
        val data = NodeData("Text", "id", text, null, Bounds(offset, 0, offset + 10, 10), true, true,
            true, false, false, false, false, false)
        return Observation("tree", 1, 0, "now", 1,
            TreeCapture(1, "test", screen, NodeTree(listOf(ObservedNode("n", null, data)), 1, false)))
    }
    private fun image(id: Int = 0) = CapturedScreenshot("image-$id", "now", uptime(), 1, 1,
        ImageSize(144, 256), 0, ImageSize(72, 128), byteArrayOf(id.toByte()), window)
    private fun translatedFrames(): Pair<IntArray, IntArray> {
        val random = java.util.Random(7)
        val base = IntArray(144 * 256) { random.nextInt(0x1000000) }
        val shifted = IntArray(144 * 256)
        for (y in 0 until 256) for (x in 0 until 144) shifted[y * 144 + x] = base[y * 144 + (x - 4).coerceIn(0, 143)]
        return base to shifted
    }
    private fun capture(tree: () -> Observation = { this.tree() }, image: () -> CapturedScreenshot = {
        Thread.sleep(2); this.image()
    }, scroll: () -> Long = { 0 }, visual: (CapturedScreenshot) -> VisualEvidence = {
        VisualEvidence(screen, IntArray(144 * 256))
    }, budget: Long = 450, afterGesture: Boolean = false,
    windowLookup: () -> WindowIdentity? = { this.window }): JointCaptureResult {
        val workers = Executors.newSingleThreadExecutor()
        try {
            return JointCapture(workers, { windowLookup() }, { 1 }, { ObservationRevision(0, 0, 0, 0) },
                { scroll() }, { tree() }, { image() }, { 0 }, 20, visual).capture(budget, afterGesture = afterGesture)
        } finally { workers.shutdownNow() }
    }

    @Test fun bothBranchesStartConcurrentlyAndRequireTwoSamples() {
        val entered = CountDownLatch(2)
        val result = capture(tree = {
            entered.countDown()
            check(entered.await(200, TimeUnit.MILLISECONDS))
            tree()
        }, image = {
            entered.countDown()
            check(entered.await(200, TimeUnit.MILLISECONDS))
            Thread.sleep(2)
            image()
        })
        assertEquals("paired_verified", result.consistency)
        assertEquals("stable", result.stability)
        assertEquals(2, result.attempts)
    }

    @Test fun singleSourceIsExplicitAndStillRequiresStability() {
        val result = capture(image = { throw ScreenshotFailure("screenshot_secure_content", 403, "protected") })
        assertEquals("accessibility_only", result.sourceMode)
        assertEquals("single_source", result.consistency)
        assertEquals("stable", result.stability)
        assertEquals("screenshot_secure_content", result.screenshot.code)
    }

    @Test fun changedTextIsLocalizedAsDynamicRegionWithoutBlockingScreenshot() {
        val reads = AtomicInteger()
        val result = capture(tree = { tree(reads.incrementAndGet().toString()) })
        // 树文字变化只记为动态区域，不再把整次截图采集判为冲突或整屏只读。
        assertEquals("paired_verified", result.consistency)
        assertEquals("partially_stable", result.stability)
        assertTrue(result.dynamicRegions.isNotEmpty())
    }

    @Test fun scrollEventsPreventPublishingEvenWithIdenticalPixels() {
        val events = AtomicInteger()
        val result = capture(scroll = { events.incrementAndGet().toLong() })
        assertEquals("unsettled", result.stability)
    }

    @Test fun localAnimationLeavesStableControlsOutsideItsRegion() {
        val frames = AtomicInteger()
        val result = capture(image = { Thread.sleep(2); image(frames.incrementAndGet()) }, visual = { frame ->
            val pixels = IntArray(144 * 256)
            if (frame.png[0] % 2 != 0) for (y in 80..159) for (x in 24..95) pixels[y * 144 + x] = 0xffffff
            VisualEvidence(screen, pixels)
        })
        assertEquals("partially_stable", result.stability)
        assertTrue(result.dynamicRegions.any { it.overlaps(Bounds(40, 100, 60, 120)) })
        assertTrue(result.dynamicRegions.none { it.overlaps(Bounds(0, 0, 20, 30)) })
    }
    @Test fun gestureWithMovingContentStillReportsLocalizedDynamicRegions() {
        val frames = AtomicInteger()
        val result = capture(tree = { throw ObservationFailure("no_active_window", "empty tree") },
            image = { image(frames.incrementAndGet()) }, afterGesture = true, visual = { frame ->
                val pixels = IntArray(144 * 256)
                if (frame.png[0] % 2 != 0) for (y in 48 until 256) for (x in 0 until 144) pixels[y * 144 + x] = 0xffffff
                VisualEvidence(screen, pixels)
            })
        assertEquals("screenshot_only", result.sourceMode)
        // 动态区域被定位，静止部分仍可操作；整屏乱动由 requireStable 在执行时拦截。
        assertEquals("partially_stable", result.stability)
        assertTrue(result.dynamicRegions.isNotEmpty())
        assertTrue(result.sampleReasons.contains("motion_or_context_reset"))
        assertNotNull(result.visual)
    }

    @Test fun verificationTreeIsReusedAsNextSampleTree() {
        val reads = AtomicInteger()
        val result = capture(tree = { reads.incrementAndGet(); tree() })
        assertEquals("stable", result.stability)
        assertEquals(2, result.attempts)
        assertEquals(3, reads.get())
        assertEquals(0L, result.sampleTimings[1].treeMs)
    }

    @Test fun unknownWindowCacheDoesNotResetStability() {
        val reads = AtomicInteger()
        val result = capture(windowLookup = { if (reads.incrementAndGet() % 3 == 0) null else window })
        assertEquals("paired_verified", result.consistency)
        assertEquals("stable", result.stability)
        assertEquals("early_stable", result.decision)
        assertTrue(result.resetReasons.isEmpty())
    }

    @Test fun pairedVideoTranslationWithStableLayoutReturnsAfterTwoSamples() {
        val (base, shifted) = translatedFrames()
        assertTrue(VisualEvidence(screen, base).translated(VisualEvidence(screen, shifted)))
        val frames = AtomicInteger()
        val result = capture(image = { Thread.sleep(2); image(frames.incrementAndGet()) }, visual = { frame ->
            VisualEvidence(screen, if (frame.png[0] % 2 != 0) base else shifted)
        })
        assertEquals("paired", result.sourceMode)
        assertEquals("partially_stable", result.stability)
        assertEquals("early_partially_stable", result.decision)
        assertEquals(2, result.attempts)
        assertTrue(result.dynamicAreaRatio > 0.9)
        assertTrue(result.resetReasons.isEmpty())
        assertEquals(2, result.sampleTimings.size)
    }

    @Test fun pairedTranslationWithLayoutMovementStillResetsStability() {
        val (base, shifted) = translatedFrames()
        val frames = AtomicInteger()
        val trees = AtomicInteger()
        val result = capture(tree = { tree(offset = trees.incrementAndGet() % 2 * 8) },
            image = { Thread.sleep(2); image(frames.incrementAndGet()) }, visual = { frame ->
                VisualEvidence(screen, if (frame.png[0] % 2 != 0) base else shifted)
            })
        assertTrue(result.resetReasons.contains("visual_translation"))
        assertNotEquals("early_partially_stable", result.decision)
    }

}
