package com.melo.android

import com.melo.android.device.background.BackgroundApiFailure
import com.melo.android.device.background.BackgroundAvailability
import org.junit.Assert.*
import org.junit.Test

class BackgroundAvailabilityTest {
    private val operations = listOf("self_check", "launch", "observe", "tap", "text", "scroll", "back")
    @Test fun lockedDeviceNeverQueriesPowerOrStartsAnOperation() {
        var locks = 0; var powers = 0; var effects = 0
        val guard = BackgroundAvailability({ locks++; true }, { powers++; true })
        operations.forEach { if (guard.allowed(it)) effects++ }
        assertEquals(operations.size, locks); assertEquals(0, powers); assertEquals(0, effects)
    }
    @Test fun screenOffNeverStartsAnOperation() {
        var locks = 0; var powers = 0; var effects = 0
        val guard = BackgroundAvailability({ locks++; false }, { powers++; false })
        operations.forEach { if (guard.allowed(it)) effects++ }
        assertEquals(operations.size, locks); assertEquals(operations.size, powers); assertEquals(0, effects)
    }
    @Test fun stateIsReadFreshOnEveryOperation() {
        var locked = false; var interactive = true; var locks = 0; var powers = 0
        val guard = BackgroundAvailability({ locks++; locked }, { powers++; interactive })
        assertTrue(guard.allowed("launch"))
        locked = true; assertFalse(guard.allowed("tap"))
        locked = false; interactive = false; assertFalse(guard.allowed("text"))
        interactive = true; assertTrue(guard.allowed("observe"))
        assertEquals(4, locks); assertEquals(3, powers)
    }
    @Test fun failuresNeverBecomeAnUnlockedDeviceOrStartEffects() {
        for (stage in listOf("keyguard", "power")) {
            var effects = 0
            val cause = IllegalStateException("service unavailable")
            val guard = BackgroundAvailability({ if (stage == "keyguard") throw cause else false }, { throw cause })
            for (operation in operations) {
                val error = runCatching { if (guard.allowed(operation)) effects++ }.exceptionOrNull() as BackgroundApiFailure
                assertEquals(stage, error.stage); assertSame(cause, error.original)
            }
            assertEquals(0, effects)
        }
    }
    @Test fun releaseCanCleanUpWithoutQueryingUnavailableState() {
        var queries = 0; var releases = 0
        val guard = BackgroundAvailability({ queries++; error("must not query") }, { queries++; error("must not query") })
        if (guard.allowed("release")) releases++
        assertEquals(0, queries); assertEquals(1, releases)
    }
}
