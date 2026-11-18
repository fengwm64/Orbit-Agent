package dev.orbit.phone.screenshot

import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import dev.orbit.phone.observation.Bounds
import org.junit.Assert.*
import org.junit.Test

class ScreenshotControllerTest {
    private val frame = CapturedScreenshot("test", "2026-11-05T00:00:00Z", 0, 1, 2,
        ImageSize(1080, 2408), 0, ImageSize(574, 1280), Bounds(0, 0, 1080, 2408), byteArrayOf(-1, -40, -1, -39))

    @Test
    fun concurrentRequestsShareCaptureAndSequentialCallsAreRateLimited() {
        val waiters = CountDownLatch(2)
        val pending = object : CompletableFuture<CapturedScreenshot>() {
            override fun get(timeout: Long, unit: TimeUnit): CapturedScreenshot {
                waiters.countDown()
                return super.get(timeout, unit)
            }
        }
        val clock = AtomicLong()
        val calls = AtomicInteger()
        val controller = ScreenshotController(ScreenshotPolicy(350, 2000), clock::get)
        controller.attach { calls.incrementAndGet(); pending }
        val executor = Executors.newFixedThreadPool(2)
        try {
            val first = executor.submit<CapturedScreenshot> { controller.capture() }
            val second = executor.submit<CapturedScreenshot> { controller.capture() }
            assertTrue(waiters.await(1, TimeUnit.SECONDS))
            pending.complete(frame)
            assertSame(frame, first.get(1, TimeUnit.SECONDS))
            assertSame(frame, second.get(1, TimeUnit.SECONDS))
            assertEquals(1, calls.get())
            val limited = assertThrows(ScreenshotFailure::class.java) { controller.capture() }
            assertEquals(429, limited.status)
            assertEquals(350L, limited.retryAfterMs)
            clock.set(351_000_000)
            assertSame(frame, controller.capture())
            assertEquals(2, calls.get())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun timeoutSettlesFutureAndDiscardsLateResult() {
        val pending = CompletableFuture<CapturedScreenshot>()
        val controller = ScreenshotController(ScreenshotPolicy(0, 20), System::nanoTime)
        controller.attach { pending }
        assertEquals("screenshot_timeout", assertThrows(ScreenshotFailure::class.java) { controller.capture() }.code)
        assertTrue(pending.isCompletedExceptionally)
        assertFalse(pending.complete(frame))
        controller.attach { CompletableFuture.completedFuture(frame) }
        assertSame(frame, controller.capture())
    }

    @Test
    fun detachUnblocksInFlightAndUnavailableCaptureIsExplicit() {
        val entered = CountDownLatch(1)
        val pending = object : CompletableFuture<CapturedScreenshot>() {
            override fun get(timeout: Long, unit: TimeUnit): CapturedScreenshot {
                entered.countDown()
                return super.get(timeout, unit)
            }
        }
        val controller = ScreenshotController(ScreenshotPolicy(0, 2000), System::nanoTime)
        assertEquals("accessibility_unavailable", assertThrows(ScreenshotFailure::class.java) { controller.capture() }.code)
        controller.attach { pending }
        val executor = Executors.newSingleThreadExecutor()
        try {
            val result = executor.submit<ScreenshotFailure> { assertThrows(ScreenshotFailure::class.java) { controller.capture() } }
            assertTrue(entered.await(1, TimeUnit.SECONDS))
            controller.detach()
            assertEquals("accessibility_unavailable", result.get(1, TimeUnit.SECONDS).code)
            assertFalse(controller.available)
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun scalingPreservesAspectAndNeverUpscales() {
        assertEquals(ImageSize(574, 1280), fittedSize(1080, 2408, 1280, 921600))
        assertEquals(ImageSize(574, 1280), fittedSize(1080, 2408, 1280, 921600))
        assertEquals(ImageSize(960, 960), fittedSize(3000, 3000, 1280, 921600))
        assertEquals(ImageSize(1280, 574), fittedSize(2408, 1080, 1280, 921600))
        assertEquals(ImageSize(320, 240), fittedSize(320, 240, 1280, 921600))
    }
}
