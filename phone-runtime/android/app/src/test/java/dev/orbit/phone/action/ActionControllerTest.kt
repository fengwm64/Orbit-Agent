package dev.orbit.phone.action

import dev.orbit.phone.observation.*
import dev.orbit.phone.screenshot.*
import dev.orbit.phone.input.*
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong
import org.junit.Assert.*
import org.junit.Test

val testScreen = ScreenGeometry(1080, 2408, 0)
val testCrop = Bounds(0, 0, 1080, 2408)
fun testFrame(id: String = "frame", pixels: IntArray = IntArray(144 * 256)) = CapturedScreenshot(id, "now", 0, 1, 1,
    ImageSize(1080, 2408), 0, ImageSize(574, 1280), testCrop, byteArrayOf(1), visual = VisualEvidence(testScreen, pixels))
fun remember(store: SnapshotStore, id: String = "frame") = store.remember(testFrame(id), store.revision(), SnapshotEvidence(emptyList(), testFrame(id).visual!!))
open class TestDriver : ActionDriver {
    var geometry = testScreen
    var calls = 0
    var point: Pair<Double, Double>? = null
    var focus: InputFocus? = null
    var pending: CompletableFuture<NativeActionResult>? = null
    override val canTap = true
    override val canType = true
    override fun currentScreen() = geometry
    private fun act(before: () -> Unit): CompletableFuture<NativeActionResult> {
        before(); calls++
        return pending ?: CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
    }
    override fun tap(x: Double, y: Double, kind: TapKind, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        point = x to y; return act(beforeDispatch)
    }
    override fun inputText(expected: InputFocus?, text: String, mode: TextInputMode, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        // expected=null（直发）只要求当前存在焦点，等价于真实 AndroidImeInput 的直发语义。
        requireInputFocus(expected ?: focus, focus, focus?.editor, focus?.packageName); return act(beforeDispatch)
    }
    override fun swipe(startX: Double, startY: Double, endX: Double, endY: Double, durationMs: Long, beforeDispatch: () -> Unit) = act(beforeDispatch)
    var scrollPath: List<Double>? = null
    override fun scroll(startX: Double, startY: Double, endX: Double, endY: Double, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        scrollPath = listOf(startX, startY, endX, endY); return act(beforeDispatch)
    }
    override fun drag(startX: Double, startY: Double, endX: Double, endY: Double, holdMs: Long, durationMs: Long, beforeDispatch: () -> Unit, beforeContinue: () -> Unit) = act(beforeDispatch)
    override fun key(key: PhoneKey, expected: InputFocus?, beforeDispatch: () -> Unit) = act(beforeDispatch)
    override fun openApp(packageName: String, beforeDispatch: () -> Unit) = act(beforeDispatch)
}
class ActionControllerTest {
    private fun controller(store: SnapshotStore) =
        ActionController(store, ActionPolicy(5, 1000, 16, 4096), Executor { it.run() }, System::nanoTime)
    @Test fun noRootOrWindowIsNeededForTapAndNavigation() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        remember(store)
        val request = ActionRequest("tap", "frame", ActionTarget.Point(287.0, 640.0))
        val result = controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertTrue(result.dispatchAttempted)
        assertEquals(540.0 to 1204.0, driver.point)
        assertEquals(result, controller.execute(request)); assertEquals(1, driver.calls)
        assertThrows(ActionFailure::class.java) { controller.execute(request.copy(target = ActionTarget.Key(PhoneKey.HOME))) }
        remember(store, "nav")
        assertEquals(ActionStatus.COMPLETED, controller.execute(ActionRequest("home", "nav", ActionTarget.Key(PhoneKey.HOME))).status)
    }
    @Test fun openAppNeedsNoSnapshotAndKeepsSnapshotsUsable() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        val result = controller.execute(ActionRequest("open", null, ActionTarget.OpenApp("app.target")))
        assertEquals(ActionStatus.COMPLETED, result.status); assertTrue(result.dispatchAttempted); assertEquals(1, driver.calls)
        // 无快照的启动不校验几何也不消费快照；屏幕几何变化后仍可完成启动。
        driver.geometry = testScreen.copy(rotation = 1)
        assertEquals(ActionStatus.COMPLETED, controller.execute(ActionRequest("open-rotated", null, ActionTarget.OpenApp("app.other"))).status)
        driver.geometry = testScreen; remember(store)
        assertEquals(ActionStatus.COMPLETED, controller.execute(ActionRequest("tap", "frame", ActionTarget.Point(10.0, 20.0))).status)
    }
    @Test fun missingFocusBlocksInputOnly() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver); remember(store)
        val rejected = controller.execute(ActionRequest("input", "frame", ActionTarget.Input("中文", TextInputMode.REPLACE)))
        assertEquals("input_focus_unavailable", rejected.error?.code); assertFalse(rejected.dispatchAttempted)
        // 拒绝消息必须携带恢复指引：重新点击输入框取得 inputFocusVerified=true 的新观察。
        assertTrue(rejected.error?.message?.contains("inputFocusVerified=true") == true)
        assertEquals(ActionStatus.COMPLETED, controller.execute(ActionRequest("tap", "frame", ActionTarget.Point(10.0, 20.0))).status)
    }
    @Test fun geometryChangesRejectBeforeDispatch() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store)
        controller.attach(driver); remember(store); driver.geometry = testScreen.copy(rotation = 1)
        val result = controller.execute(ActionRequest("tap", "frame", ActionTarget.Point(10.0, 20.0)))
        assertEquals(ActionStatus.REJECTED, result.status); assertFalse(result.dispatchAttempted); assertEquals(0, driver.calls)
    }
    @Test fun tapDispatchesWithPartiallyStableSnapshot() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store)
        controller.attach(driver)
        val frame = testFrame("moving")
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(listOf(Bounds(300, 80, 500, 180)), frame.visual!!)))
        val result = controller.execute(ActionRequest("moving-tap", "moving", ActionTarget.Point(210.0, 96.0)))
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertTrue(result.dispatchAttempted); assertEquals(1, driver.calls)
    }
    @Test fun croppedSnapshotMapsImagePointsThroughCropOffset() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        // 状态栏 132px、导航栏 132px：内容区 (0,132,1080,2276) 缩为 644×1280。
        val frame = CapturedScreenshot("cropped", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
            ImageSize(644, 1280), Bounds(0, 132, 1080, 2276), byteArrayOf(1),
            visual = VisualEvidence(ScreenGeometry(1080, 2144, 0), IntArray(144 * 256)))
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!)))
        val result = controller.execute(ActionRequest("cropped-tap", "cropped", ActionTarget.Point(322.0, 640.0)))
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertTrue(result.dispatchAttempted)
        assertEquals(540.0 to 1204.0, driver.point)
    }
    @Test fun sideNavigationCropMapsImagePointsThroughLeftOffset() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver().apply { geometry = ScreenGeometry(2408, 1080, 1) }
        val controller = controller(store); controller.attach(driver)
        // 横屏单侧导航栏 126px：内容区 (126,0,2408,1080) 缩为 1280×600。
        val frame = CapturedScreenshot("side", "now", 0, 1, 1, ImageSize(2408, 1080), 1,
            ImageSize(1280, 600), Bounds(126, 0, 2408, 1080), byteArrayOf(1),
            visual = VisualEvidence(ScreenGeometry(2282, 1080, 1), IntArray(144 * 256)))
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!)))
        val result = controller.execute(ActionRequest("side-tap", "side", ActionTarget.Point(640.0, 300.0)))
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertEquals(1267.0 to 540.0, driver.point)
    }
    @Test fun dynamicAllowanceDoesNotCoverAdjacentStaticChange() {
        val evidence = SnapshotEvidence(listOf(Bounds(10, 10, 30, 30)), testFrame().visual!!)
        assertTrue(evidence.isDynamic(Bounds(12, 12, 28, 28)))
        assertFalse(evidence.isDynamic(Bounds(20, 20, 40, 40)))
    }
    @Test fun delayedCommitCannotExtendCaptureExpiration() {
        val clock = AtomicLong(); val store = SnapshotStore(SnapshotPolicy(4, 100), clock::get)
        val frame = testFrame(); clock.set(8_000_000)
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!), 10_000_000))
        clock.set(10_000_000)
        assertEquals("snapshot_expired", assertThrows(ActionFailure::class.java) { store.get(frame.snapshotId) }.code)
    }
    @Test fun expiredConsumedAndDisconnectedSnapshotsAreUnavailable() {
        val clock = AtomicLong(); val store = SnapshotStore(SnapshotPolicy(4, 10), clock::get)
        remember(store); clock.set(10_000_000)
        assertEquals("snapshot_expired", assertThrows(ActionFailure::class.java) { store.get("frame") }.code)
        remember(store, "consumed"); val owner = store.claim(store.get("consumed"))
        assertThrows(ActionFailure::class.java) { store.get("consumed") }; store.release(owner)
        remember(store, "old"); val revision = store.revision(); store.reset()
        assertFalse(store.remember(testFrame("late"), revision, SnapshotEvidence(emptyList(), testFrame().visual!!)))
        assertThrows(ActionFailure::class.java) { store.get("old") }
    }
    @Test fun pendingAndDisconnectNeverResendOrClaimSuccess() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver().apply { pending = CompletableFuture() }; val controller = controller(store)
        controller.attach(driver); remember(store)
        val request = ActionRequest("once", "frame", ActionTarget.Key(PhoneKey.BACK))
        assertEquals(ActionStatus.UNKNOWN, controller.execute(request).status)
        assertThrows(ActionFailure::class.java) { controller.capture {} }
        controller.detach()
        assertEquals(ActionStatus.UNKNOWN, controller.result("once").status)
        driver.pending!!.complete(NativeActionResult(ActionStatus.COMPLETED))
        assertEquals(ActionStatus.UNKNOWN, controller.result("once").status); assertEquals(1, driver.calls)
    }
    @Test fun directActionsNeedNoSnapshotAndScaleNormalizedCoordinates() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("dtap", null, ActionTarget.Point(0.5, 0.5), direct = true)).status)
        assertEquals(539.5 to 1203.5, driver.point)
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("dswipe", null, ActionTarget.Swipe(0.0, 0.0, 1.0, 1.0, 400), direct = true)).status)
        // 直发不消费、不创建快照：后续观察快照路径仍可用。
        remember(store)
        assertEquals(ActionStatus.COMPLETED, controller.execute(ActionRequest("stap", "frame", ActionTarget.Point(10.0, 20.0))).status)
    }
    @Test fun directInputRequiresSomeCurrentFocusButNotASnapshot() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        val rejected = controller.execute(ActionRequest("dtext", null, ActionTarget.Input("hi", TextInputMode.INSERT), direct = true))
        assertEquals("input_focus_unavailable", rejected.error?.code)
        driver.focus = InputFocus(7, "app", "field", "EditText", Bounds(1, 2, 3, 4), true, true, true, false, Any())
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("dtext2", null, ActionTarget.Input("hi", TextInputMode.INSERT), direct = true)).status)
    }
    @Test fun semanticScrollUsesVisibleContentGeometry() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        val frame = CapturedScreenshot("scroll", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
            ImageSize(602, 1280), Bounds(0, 114, 1080, 2408), byteArrayOf(1),
            visual = VisualEvidence(ScreenGeometry(1080, 2294, 0), IntArray(144 * 256)))
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!)))
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("scroll-up", "scroll", ActionTarget.Scroll(ScrollDirection.UP, 0.5))).status)
        // 内容区 (0,114)-(1080,2408)：中心 (540,1261)，0.5 屏的半程为 573.5。
        assertEquals(listOf(540.0, 1834.5, 540.0, 687.5), driver.scrollPath)
    }
    @Test fun horizontalScrollUsesContentWidthAndDirection() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        val frame = CapturedScreenshot("scroll-left", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
            ImageSize(602, 1280), Bounds(0, 114, 1080, 2408), byteArrayOf(1),
            visual = VisualEvidence(ScreenGeometry(1080, 2294, 0), IntArray(144 * 256)))
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!)))
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("scroll-left", "scroll-left", ActionTarget.Scroll(ScrollDirection.LEFT, 0.5))).status)
        // 内容区宽 1080，半程 270：起点 (810,1261)，终点 (270,1261)。
        assertEquals(listOf(810.0, 1261.0, 270.0, 1261.0), driver.scrollPath)
    }
    @Test fun scrollDistanceOutsideTheRangeIsRejected() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver); remember(store)
        assertEquals(ActionStatus.REJECTED,
            controller.execute(ActionRequest("bad-scroll", "frame", ActionTarget.Scroll(ScrollDirection.UP, 0.95))).status)
        assertNull(driver.scrollPath)
    }
    @Test fun verticalScrollHonorsDirectionAndFullRange() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        val frame = CapturedScreenshot("scroll-down", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
            ImageSize(602, 1280), Bounds(0, 114, 1080, 2408), byteArrayOf(1),
            visual = VisualEvidence(ScreenGeometry(1080, 2294, 0), IntArray(144 * 256)))
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!)))
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("scroll-down", "scroll-down", ActionTarget.Scroll(ScrollDirection.DOWN, 0.9))).status)
        // 0.9 距离：中心 1261 ± 1032.3，两端各留 5%。
        val path = driver.scrollPath!!
        assertEquals(540.0, path[0], 0.001)
        assertEquals(228.7, path[1], 0.001)
        assertEquals(540.0, path[2], 0.001)
        assertEquals(2293.3, path[3], 0.001)
    }
    @Test fun rightScrollMovesInTheOppositeDirectionOfLeft() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver)
        val frame = CapturedScreenshot("scroll-right", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
            ImageSize(602, 1280), Bounds(0, 114, 1080, 2408), byteArrayOf(1),
            visual = VisualEvidence(ScreenGeometry(1080, 2294, 0), IntArray(144 * 256)))
        assertTrue(store.remember(frame, store.revision(), SnapshotEvidence(emptyList(), frame.visual!!)))
        assertEquals(ActionStatus.COMPLETED,
            controller.execute(ActionRequest("scroll-right", "scroll-right", ActionTarget.Scroll(ScrollDirection.RIGHT, 0.5))).status)
        assertEquals(listOf(270.0, 1261.0, 810.0, 1261.0), driver.scrollPath)
    }
    @Test fun horizontalDistanceAboveTheSafeRangeIsRejected() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = TestDriver(); val controller = controller(store); controller.attach(driver); remember(store)
        assertEquals(ActionStatus.REJECTED,
            controller.execute(ActionRequest("wide-scroll", "frame", ActionTarget.Scroll(ScrollDirection.LEFT, 0.9))).status)
        assertNull(driver.scrollPath)
    }
    @Test fun captureExcludesActionsAndParametersRemainValidated() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val controller = controller(store); val driver = TestDriver(); controller.attach(driver); remember(store)
        controller.capture { assertThrows(ActionFailure::class.java) { controller.execute(ActionRequest("busy", "frame", ActionTarget.Key(PhoneKey.HOME))) } }
        assertEquals(ActionStatus.REJECTED, controller.execute(ActionRequest("bad", "frame", ActionTarget.Point(574.0, 0.0))).status)
        assertEquals(ActionStatus.REJECTED, controller.execute(ActionRequest("bad-swipe", "frame", ActionTarget.Swipe(0.5, 0.5, 0.5, 0.5, 400))).status)
        assertEquals(0, driver.calls)
    }
}
