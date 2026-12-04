package com.melo.android

import android.hardware.display.DisplayManager
import android.os.Build
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.device.background.BackgroundAccess
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Real UserService lifecycle, opt-in on a prepared owned emulator only; never on a phone. */
class BackgroundShizukuFlowTest {
    @Test fun realShizukuBindsCreatesReleasesAndRebindsAnEmptyDisplay() = runBlocking {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        assumeTrue("Requires an explicitly prepared Shizuku emulator fixture",
            InstrumentationRegistry.getArguments().getString("shizukuFixture") == "true")
        check(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")) { "emulator_only" }
        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        val displays = app.getSystemService(DisplayManager::class.java)
        val before = displays.displays.map { it.displayId }.toSet()
        val access = BackgroundAccess(app)
        access.attach()
        try {
            assertTrue("Shizuku must be running", access.status.value.running)
            assertTrue("Fixture authorization must be granted", access.status.value.granted)
            repeat(2) {
                access.selfCheck()
                val result = access.status.value.result
                assertFalse(access.status.value.busy)
                assertTrue(result, result.startsWith("建屏并释放通过（UID 2000）"))
                assertFalse(result, result.contains("解绑未确认"))
                // Display removal and Shizuku process retirement are asynchronous; bound the wait.
                val until = android.os.SystemClock.uptimeMillis() + 5_000
                var gone = false
                while (android.os.SystemClock.uptimeMillis() < until) {
                    val processes = instrumentation.uiAutomation.executeShellCommand("ps -A -o NAME").use {
                        java.io.FileInputStream(it.fileDescriptor).bufferedReader().readText()
                    }
                    gone = "com.melo.android:background_check" !in processes && displays.displays.map { it.displayId }.toSet() == before
                    if (gone) break
                    Thread.sleep(100)
                }
                assertTrue("Self-check left a process or display behind", gone)
            }
        } finally { access.detach() }
    }
}
