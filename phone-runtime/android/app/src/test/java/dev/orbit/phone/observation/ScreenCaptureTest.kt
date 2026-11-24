package dev.orbit.phone.observation
import dev.orbit.phone.action.testFrame
import dev.orbit.phone.screenshot.CapturedScreenshot
import dev.orbit.phone.screenshot.ImageSize
import dev.orbit.phone.screenshot.ScreenshotFailure
import org.junit.Assert.*
import org.junit.Test

class ScreenCaptureTest {
    private data class Run(val result: ScreenCaptureResult, val calls: Int)

    private val texture = java.util.Random(7).let { random ->
        IntArray(VisualEvidence.WIDTH * VisualEvidence.HEIGHT) { random.nextInt(0x1000000) }
    }

    private fun execute(frames: List<CapturedScreenshot>, budgetMs: Long = 1000, afterGesture: Boolean = false): Run {
        var clock = 0L; var calls = 0
        val capture = ScreenCapture({ _ ->
            val frame = frames[calls]
            calls++; clock += 10
            frame
        }, { 0 }, 0, 2, 3, 4, { clock })
        return Run(capture.capture(budgetMs, afterGesture), calls)
    }

    private fun pixels(values: Map<Int, Int> = emptyMap()): IntArray {
        val pixels = IntArray(VisualEvidence.WIDTH * VisualEvidence.HEIGHT)
        for ((tile, color) in values) for (i in 0 until 8) pixels[tile * 8 + i] = color
        return pixels
    }

    private fun shifted(shift: Int) = IntArray(VisualEvidence.WIDTH * VisualEvidence.HEIGHT) { index ->
        val x = index % VisualEvidence.WIDTH
        texture[index - x + (x - shift + VisualEvidence.WIDTH) % VisualEvidence.WIDTH]
    }

    private fun expectedRegions(previous: CapturedScreenshot, current: CapturedScreenshot): List<Bounds> {
        val evidence = VisualEvidence.read(current)
        val content = evidence.screen
        return VisualEvidence.read(previous).changes(evidence).map { region -> Bounds(
            region.left * current.image.width / content.width,
            region.top * current.image.height / content.height,
            region.right * current.image.width / content.width,
            region.bottom * current.image.height / content.height) }
    }

    @Test fun stableFramesRequireTwoConsecutiveQuietPairs() {
        val frames = (1..3).map { testFrame("$it") }
        val run = execute(frames)
        assertEquals("stable", run.result.stability)
        assertEquals(3, run.calls); assertEquals("3", run.result.frame.snapshotId)
        assertTrue(run.result.dynamicRegions.isEmpty()); assertNull(run.result.frame.focus)
    }

    @Test fun oneShotAndMultiStageTransitionsEndAsStableWithoutStaleRegions() {
        val a = testFrame("a")
        val b = testFrame("b", pixels(mapOf(0 to 0xffffff)))
        val c = testFrame("c", pixels(mapOf(0 to 0x808080)))
        for (frames in listOf(listOf(a, b, b, b), listOf(a, b, c, c, c))) {
            val run = execute(frames)
            assertEquals("stable", run.result.stability)
            assertEquals(frames.size, run.calls)
            assertEquals(frames.last().snapshotId, run.result.frame.snapshotId)
            assertTrue(run.result.dynamicRegions.isEmpty())
        }
    }

    @Test fun persistentOverlappingMotionReturnsOnlyTheLatestPairRegions() {
        val frames = listOf(
            testFrame("1"),
            testFrame("2", pixels(mapOf(0 to 0xffffff))),
            testFrame("3", pixels(mapOf(0 to 0x808080, 1 to 0xffffff))),
            testFrame("4", pixels(mapOf(0 to 0x404040, 1 to 0x808080, 2 to 0xffffff))),
            testFrame("5", pixels(mapOf(0 to 0x202020, 1 to 0x404040, 2 to 0x808080, 3 to 0xffffff))))
        val run = execute(frames)
        assertEquals("partially_stable", run.result.stability)
        assertEquals(5, run.calls); assertEquals("5", run.result.frame.snapshotId)
        assertEquals(expectedRegions(frames[3], frames[4]), run.result.dynamicRegions)
        assertNotEquals(expectedRegions(frames[2], frames[3]), run.result.dynamicRegions)
    }

    @Test fun convergingMotionReturnsStableWithoutStaleTrailRegions() {
        // 惯性滚动尾巴：连续同位帧差凑满阈值后，确认对为空 → 按 stable 返回，不再携带拖影区域。
        val frames = listOf(
            testFrame("1"),
            testFrame("2", pixels(mapOf(0 to 0xffffff))),
            testFrame("3", pixels(mapOf(0 to 0x808080))),
            testFrame("4", pixels(mapOf(0 to 0x404040))),
            testFrame("5", pixels(mapOf(0 to 0x404040))))
        val run = execute(frames, afterGesture = true)
        assertEquals("stable", run.result.stability)
        assertEquals(5, run.calls); assertEquals("5", run.result.frame.snapshotId)
        assertTrue(run.result.dynamicRegions.isEmpty())
    }

    @Test fun disjointConfirmationChangeResetsChainAndKeepsSampling() {
        // 确认对出现不重叠的新变化：旧运动链条已断，不据此宣称静止，重置后按正常规则继续采样。
        val frames = listOf(
            testFrame("1"),
            testFrame("2", pixels(mapOf(0 to 0xffffff))),
            testFrame("3", pixels(mapOf(0 to 0x808080))),
            testFrame("4", pixels(mapOf(0 to 0x404040))),
            testFrame("5", pixels(mapOf(0 to 0x404040, 4 to 0xffffff))),
            testFrame("6", pixels(mapOf(0 to 0x404040, 4 to 0xffffff))),
            testFrame("7", pixels(mapOf(0 to 0x404040, 4 to 0xffffff))))
        val run = execute(frames)
        assertEquals("stable", run.result.stability)
        assertEquals(7, run.calls); assertEquals("7", run.result.frame.snapshotId)
        assertTrue(run.result.dynamicRegions.isEmpty())
    }

    @Test fun persistentNonOverlappingMotionHasBoundedFallback() {
        val frames = (0..5).map { index ->
            val changed = (0 until index).associate { step -> step * 4 to 0xffffff }
            testFrame("${index + 1}", pixels(changed))
        }
        val run = execute(frames)
        assertEquals("partially_stable", run.result.stability)
        assertEquals(6, run.calls); assertEquals("6", run.result.frame.snapshotId)
        assertEquals(expectedRegions(frames[4], frames[5]), run.result.dynamicRegions)
    }

    @Test fun scatteredBurstEndingAtThresholdReturnsStable() {
        // 串行加载在阈值对处收尾：4 对散点变化后确认对为空 → stable，不携带过期拖影区域。
        val tiles = listOf(emptyMap(), mapOf(0 to 0xffffff), mapOf(0 to 0xffffff, 4 to 0xffffff),
            mapOf(0 to 0xffffff, 4 to 0xffffff, 8 to 0xffffff), mapOf(0 to 0xffffff, 4 to 0xffffff, 8 to 0xffffff, 12 to 0xffffff))
        val frames = (tiles + tiles.last()).mapIndexed { index, changed ->
            testFrame("${index + 1}", pixels(changed))
        }
        val run = execute(frames)
        assertEquals("stable", run.result.stability)
        assertEquals(6, run.calls); assertEquals("6", run.result.frame.snapshotId)
        assertTrue(run.result.dynamicRegions.isEmpty())
    }

    @Test fun fullScreenMotionInvalidatesLocalCandidateBeforeQuietWindow() {
        val settled = pixels().apply { fill(0x808080) }
        val frames = listOf(testFrame("1"), testFrame("2", pixels(mapOf(0 to 0xffffff))),
            testFrame("3", settled), testFrame("4", settled), testFrame("5", settled))
        val run = execute(frames)
        assertEquals("stable", run.result.stability)
        assertEquals(5, run.calls); assertTrue(run.result.dynamicRegions.isEmpty())
    }

    @Test fun translatedGestureFramesCannotSatisfyPersistentMotionWindow() {
        val frames = listOf(0, 4, 8, 12, 12, 12).mapIndexed { index, shift ->
            testFrame("${index + 1}", shifted(shift))
        }
        val run = execute(frames, afterGesture = true)
        assertEquals("stable", run.result.stability)
        assertEquals(6, run.calls); assertEquals("6", run.result.frame.snapshotId)
    }

    @Test fun contentGeometryChangeResetsQuietWindow() {
        val changedGeometry = ScreenGeometry(1080, 2000, 0)
        fun frame(id: String, geometry: ScreenGeometry) = testFrame(id).copy(visual = VisualEvidence(geometry, pixels()))
        val frames = listOf(frame("1", dev.orbit.phone.action.testScreen), frame("2", dev.orbit.phone.action.testScreen),
            frame("3", changedGeometry), frame("4", changedGeometry), frame("5", changedGeometry))
        val run = execute(frames)
        assertEquals("stable", run.result.stability)
        assertEquals(5, run.calls); assertEquals("5", run.result.frame.snapshotId)
    }

    @Test fun croppedFramesReportDynamicRegionsInImageCoordinates() {
        val frames = (1..5).map { calls ->
            val color = when (calls) { 1 -> 0; 2 -> 0xffffff; 3 -> 0x808080; 4 -> 0x404040; else -> 0x202020 }
            val pixels = pixels(if (color == 0) emptyMap() else mapOf(0 to color))
            CapturedScreenshot("$calls", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
                ImageSize(644, 1280), Bounds(0, 132, 1080, 2276), byteArrayOf(1),
                visual = VisualEvidence(ScreenGeometry(1080, 2144, 0), pixels))
        }
        val run = execute(frames)
        assertEquals("partially_stable", run.result.stability)
        assertEquals(5, run.calls)
        // 证据平面 (0,0,75,84) 换算到 644×1280 图片坐标，不添加状态栏偏移。
        assertEquals(listOf(Bounds(0, 0, 44, 50)), run.result.dynamicRegions)
    }

    @Test fun continuousFullScreenMotionIsBounded() {
        var clock = 0L; var calls = 0
        val capture = ScreenCapture({ _ ->
            clock += 10
            testFrame("${++calls}", IntArray(144 * 256) { if (calls % 2 == 0) 0xffffff else 0 })
        }, { 0 }, 0, 2, 3, 4, { clock })
        val result = capture.capture(50)
        assertEquals("unsettled", result.stability); assertEquals(5, calls)
        assertEquals("5", result.frame.snapshotId); assertTrue(result.dynamicRegions.isEmpty())
    }

    @Test fun retryableScreenshotFailuresDoNotConsumeEvidenceFrames() {
        for (code in listOf("screenshot_rate_limited", "screenshot_changed", "screenshot_timeout")) {
            var clock = 0L; var calls = 0
            val capture = ScreenCapture({ _ ->
                calls++; clock += 10
                if (calls == 1) throw ScreenshotFailure(code, 429, "重试", 0)
                testFrame("$calls")
            }, { 0 }, 0, 2, 3, 4, { clock })
            val result = capture.capture(100)
            assertEquals("stable", result.stability)
            assertEquals(4, calls); assertEquals(3, result.attempts)
        }
    }

    @Test fun timeoutWithoutAnyFrameStillFailsWithinBudget() {
        var clock = 0L; var calls = 0
        val capture = ScreenCapture({ _ ->
            calls++; clock += 20
            throw ScreenshotFailure("screenshot_timeout", 504, "超时")
        }, { 0 }, 0, 2, 3, 4, { clock })
        val failure = assertThrows(ScreenshotFailure::class.java) { capture.capture(50) }
        assertEquals("screenshot_timeout", failure.code)
        assertTrue(calls >= 2)
    }

    @Test fun timeoutThenFrameWithinBudgetReturnsUnsettledWithImage() {
        // 慢设备单次超时吃掉约 3s 预算后仍抢到一帧：按 unsettled 带图返回，而不是终止后无图。
        var clock = 0L; var calls = 0
        val late = testFrame("late")
        val capture = ScreenCapture({ _ ->
            calls++
            if (calls == 1) {
                clock += 3000
                throw ScreenshotFailure("screenshot_timeout", 504, "超时")
            }
            clock += 20
            late
        }, { 0 }, 0, 2, 3, 4, { clock })
        val result = capture.capture(3005)
        assertEquals("unsettled", result.stability)
        assertEquals("late", result.frame.snapshotId)
        assertEquals(1, result.attempts)
        assertEquals(2, calls)
        assertTrue(result.dynamicRegions.isEmpty())
    }

    @Test fun completedWindowAfterBudgetCannotReturnSuccess() {
        val frames = (1..3).map { testFrame("$it") }
        val run = execute(frames, budgetMs = 25)
        assertEquals("unsettled", run.result.stability)
        assertEquals(3, run.calls); assertEquals("3", run.result.frame.snapshotId)
        assertTrue(run.result.dynamicRegions.isEmpty())
    }

    @Test fun connectionResetRejectsCapture() {
        var revision = 0L
        val capture = ScreenCapture({ _ -> revision++; testFrame() }, { revision }, 0, 2, 3, 4)
        assertEquals("connection_changed", assertThrows(ObservationFailure::class.java) { capture.capture(100) }.code)
    }
}
