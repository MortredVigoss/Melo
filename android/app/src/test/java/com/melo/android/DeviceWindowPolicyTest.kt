package com.melo.android

import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class DeviceWindowPolicyTest {
    // 2026-11-10. Seen on the emulator: a window observed at y=27 during the slide that ends an app launch
    // was at y=10 when the tap that followed was checked, and at y=0 after it. The observation had been
    // reported as stable, and the tap was refused as stale_screen about one run in three.
    @Test fun aScreenIsReadOnlyWhenItsWindowHasStoppedMoving() = kotlinx.coroutines.runBlocking {
        fun rest(frames: List<Int>, generations: List<Int> = emptyList()): Pair<Int, Int> {
            var pauses = 0; var read = 0
            val frame = { frames[minOf(read++, frames.size - 1)] }
            kotlinx.coroutines.runBlocking { DeviceWindowPolicy.awaitRest({ generations.getOrElse(pauses) { generations.lastOrNull() ?: 0 } }, frame) { pauses++ } }
            return pauses to frames[minOf(read - 1, frames.size - 1)]
        }
        assertEquals("a window at rest costs one pause, as before", 1 to 0, rest(listOf(0, 0)))
        assertEquals("a sliding window is waited for until two looks agree", 3 to 0, rest(listOf(27, 10, 0, 0)))
        assertEquals("content that keeps changing is waited for too", 3, rest(listOf(0), listOf(0, 1, 2, 2, 2)).first)
        assertEquals("the wait is bounded: a page that never rests is read after five pauses", 5, rest((0..40).toList()).first)
    }
    @Test fun postIntentReadWaitsForTheNewRootAndDoesNotRetryDenials() = runBlocking {
        var elapsed = 0L
        var calls = 0
        val root = awaitIntentRoot({ elapsed }, { elapsed += it }) {
            if (++calls < 3) null else "current foreground"
        }
        assertEquals("current foreground", root)
        assertEquals(3, calls)
        assertEquals(300L, elapsed)
        val denied = runCatching {
            awaitIntentRoot<String>({ elapsed }, { fail("Must not wait past a denial") }) {
                throw SecurityException("protected")
            }
        }
        assertTrue(denied.exceptionOrNull() is SecurityException)
    }

    @Test fun unavailablePostIntentRootTimesOutAndHonoursCancellation() = runBlocking {
        var elapsed = 0L
        var reads = 0
        assertNull(awaitIntentRoot<String>({ elapsed }, { elapsed += it }) { reads++; null })
        assertEquals(3_000L, elapsed)
        assertEquals(21, reads)
        var cancelledReads = 0
        val task = launch {
            awaitIntentRoot<String>({ elapsed }, { cancel() }) { cancelledReads++; null }
        }
        task.join()
        assertTrue(task.isCancelled)
        assertEquals(1, cancelledReads)
    }

    @Test fun launchWaitsForDelayedAppWindowWithoutRetryingTheLaunch() = runBlocking {
        var checks = 0; var pauses = 0
        assertTrue(DeviceWindowPolicy.settleLaunch("com.tencent.mm", {
            DeviceForegroundWindow(if (++checks < 3) "com.samsung.android.sidegesturepad" else "com.tencent.mm")
        }, { pauses++ }))
        assertEquals(3, checks); assertEquals(2, pauses)
    }
    @Test fun slowColdLaunchWaitsThroughTheUnfocusedSystemDecoration() = runBlocking {
        var elapsed = 0L
        assertTrue(DeviceWindowPolicy.settleLaunch("com.android.settings", {
            DeviceForegroundWindow(if (elapsed < 6_000) "com.android.systemui" else "com.android.settings")
        }, { elapsed += it }, monotonicMillis = { elapsed }))
        assertEquals(6_000L, elapsed)
    }
    @Test fun aFocusedAppMayReceiveItsAccessibleRootAfterItsFirstFrame() = runBlocking {
        var elapsed = 0L
        assertTrue(DeviceWindowPolicy.settleLaunch("target", {
            DeviceForegroundWindow(if (elapsed < 4_500) "" else "target", focusedApplication = true)
        }, { elapsed += it }, originPackage = "origin", monotonicMillis = { elapsed }))
        assertEquals(4_500L, elapsed)
        assertFalse(DeviceWindowPolicy.settleLaunch("target", { DeviceForegroundWindow("", blockingSystem = true) },
            { fail("A focused system window blocks even when its root is missing") }))
    }
    @Test fun aLateAccessibilityReadCannotRestartTheLaunchDeadline() = runBlocking {
        var elapsed = 0L
        assertFalse(DeviceWindowPolicy.settleLaunch("target", {
            elapsed += 10_001
            DeviceForegroundWindow("target", focusedApplication = true)
        }, { fail("The read already consumed the deadline") }, monotonicMillis = { elapsed }))
    }
    @Test fun launchStopsAtAnotherFocusedAppDuringTheHandoff() = runBlocking {
        var elapsed = 0L
        assertFalse(DeviceWindowPolicy.settleLaunch("target", {
            DeviceForegroundWindow(if (elapsed == 0L) "origin" else "another", focusedApplication = true)
        }, { elapsed += it }, originPackage = "origin", monotonicMillis = { elapsed }))
        assertEquals(150L, elapsed)
    }
    @Test fun launchDoesNotExtendItsWaitForTheOriginalAppToYieldFocus() = runBlocking {
        var elapsed = 0L
        assertFalse(DeviceWindowPolicy.settleLaunch("target", {
            DeviceForegroundWindow("origin", focusedApplication = true)
        }, { elapsed += it }, originPackage = "origin", monotonicMillis = { elapsed }))
        assertEquals(3_000L, elapsed)
    }
    @Test fun cancellingWhileNoWindowHasFocusStopsEveryFurtherObservation() = runBlocking {
        val waiting = CompletableDeferred<Unit>()
        var reads = 0
        val job = launch {
            DeviceWindowPolicy.settleLaunch("target", { reads++; DeviceForegroundWindow("") },
                { waiting.complete(Unit); awaitCancellation() })
        }
        waiting.await()
        job.cancelAndJoin()
        assertEquals(1, reads)
    }
    @Test fun launchWaitDoesNotSkipAFocusedSystemDialog() = runBlocking {
        var checks = 0
        assertFalse(DeviceWindowPolicy.settleLaunch("com.tencent.mm", {
            checks++; DeviceForegroundWindow("com.android.permissioncontroller", blockingSystem = true)
        }, { fail("Must not wait through a foreground dialog") }))
        assertEquals(1, checks)
    }
    @Test fun unavailableAppWindowHasABoundedWait() = runBlocking {
        var elapsed = 0L; var checks = 0; var pauses = 0
        assertFalse(DeviceWindowPolicy.settleLaunch("com.tencent.mm", { checks++; DeviceForegroundWindow("com.samsung.android.sidegesturepad") },
            { pauses++; elapsed += it }, monotonicMillis = { elapsed }))
        assertEquals(10_000L, elapsed); assertEquals(pauses + 1, checks)
    }
    @Test fun focusedAppWithRedactedTreeWinsOverSamsungGestureDecoration() {
        val app = DeviceWindowState(1, focused = true, active = false, layer = 0, rootVisible = false)
        val edge = DeviceWindowState(2, focused = false, active = true, layer = 5, rootVisible = true)
        assertEquals(listOf(1, 2), DeviceWindowPolicy.observationOrder(listOf(edge, app)))
    }
    @Test fun focusedSystemDialogStillBlocksTheUnderlyingAppEvenWithNoReadableTree() {
        val app = DeviceWindowState(1, focused = false, active = false, layer = 0, rootVisible = true)
        val dialog = DeviceWindowState(2, focused = true, active = true, layer = 3, rootVisible = false)
        assertEquals(listOf(2, 1), DeviceWindowPolicy.observationOrder(listOf(app, dialog)))
        assertFalse(DeviceWindowPolicy.sameApp(DeviceWindowIdentity(2, "com.android.permissioncontroller"), DeviceWindowIdentity(1, "com.tencent.mm")))
    }
    @Test fun hiddenRootsKeyboardAndOwnOverlaysDoNotBecomeObservationTargets() {
        val app = DeviceWindowState(1, true, true, 0, false)
        val hidden = DeviceWindowState(2, false, false, 4, false)
        val keyboard = DeviceWindowState(3, true, true, 8, true, excluded = true)
        val ownOverlay = DeviceWindowState(4, true, true, 9, true, excluded = true)
        assertEquals(listOf(1), DeviceWindowPolicy.observationOrder(listOf(hidden, keyboard, ownOverlay, app)))
    }
    @Test fun relatedPanesCannotCrossTheForegroundPackageBoundary() {
        val right = DeviceWindowIdentity(2, "com.android.settings", listOf(928, 0, 1856, 2160))
        assertTrue(DeviceWindowPolicy.sameApp(right, right))
        assertTrue(DeviceWindowPolicy.sameApp(right, DeviceWindowIdentity(1, "com.android.settings", listOf(0, 0, 928, 2160))))
        assertFalse(DeviceWindowPolicy.sameApp(right, DeviceWindowIdentity(4, "com.android.settings", listOf(1000, 300, 1700, 1500))))
        assertFalse(DeviceWindowPolicy.sameApp(right, DeviceWindowIdentity(3, "com.melo.android")))
        assertFalse(DeviceWindowPolicy.sameApp(DeviceWindowIdentity(2, ""), DeviceWindowIdentity(1, "")))
    }
    @Test fun windowSelectionCannotBeUsedOnAnActionOrAsAString() {
        DeviceTools.validate(buildJsonObject { put("action", "observe"); put("window_id", 17) })
        for (arguments in listOf(
            buildJsonObject { put("action", "tap"); put("screen_id", "s1"); put("window_id", 17) },
            buildJsonObject { put("action", "observe"); put("window_id", "17") },
            buildJsonObject { put("action", "observe"); put("window_id", -1) },
        )) assertTrue(runCatching { DeviceTools.validate(arguments) }.isFailure)
    }
}
