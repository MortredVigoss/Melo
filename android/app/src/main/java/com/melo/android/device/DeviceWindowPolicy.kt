package com.melo.android.device

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

data class DeviceWindowIdentity(val id: Int, val packageName: String, val bounds: List<Int> = emptyList())
data class DeviceWindowState(val id: Int, val focused: Boolean, val active: Boolean, val layer: Int, val rootVisible: Boolean, val excluded: Boolean = false)
data class DeviceForegroundWindow(val packageName: String, val blockingSystem: Boolean = false, val focusedApplication: Boolean = false)

object DeviceWindowPolicy {
    private const val WINDOW_POLL_MS = 150L
    private const val LAUNCH_HANDOFF_MS = 3_000L
    private const val WINDOW_DELIVERY_MS = 10_000L

    /** A cold app can take seconds to publish a readable window after focus leaves its launcher. */
    suspend fun settleLaunch(
        expectedPackage: String, current: () -> DeviceForegroundWindow,
        pause: suspend (Long) -> Unit = { delay(it) }, originPackage: String = "",
        monotonicMillis: () -> Long = { System.nanoTime() / 1_000_000 }
    ): Boolean {
        val start = monotonicMillis()
        while (true) {
            currentCoroutineContext().ensureActive()
            val window = current()
            currentCoroutineContext().ensureActive()
            val elapsed = monotonicMillis() - start
            if (window.blockingSystem || elapsed > WINDOW_DELIVERY_MS) return false
            if (window.packageName == expectedPackage) return true
            val identifiedApp = window.focusedApplication && window.packageName.isNotBlank()
            if (identifiedApp && window.packageName != originPackage) return false
            val budget = if (identifiedApp) LAUNCH_HANDOFF_MS else WINDOW_DELIVERY_MS
            val remaining = budget - elapsed
            if (remaining <= 0) return false
            pause(minOf(WINDOW_POLL_MS, remaining))
        }
    }

    /**
     * The bounded quiet wait before a screen is read: no content event, and the window frame the same
     * across one pause. The system slides a newly launched window into place for about a third of a
     * second and sends no content event while it does; read mid-slide, the frame differed a moment
     * later, so the next action was refused as stale_screen (or, by coordinates, landed beside its
     * target). Animated pages stay usable: after [attempts] pauses the screen is read as it is.
     */
    suspend fun awaitRest(generation: () -> Any?, frame: () -> Any?, attempts: Int = 5, pause: suspend () -> Unit = { delay(120) }) {
        var seen = frame()
        repeat(attempts) {
            val before = generation(); pause(); val now = frame()
            if (generation() == before && now == seen) return
            seen = now
        }
    }

    /** A redacted Accessibility root is not evidence that its focused window is hidden.
     * Touch-active edge/gesture decorations must not replace the input-focused app.
     * Focused system dialogs stay eligible even when their own tree is unavailable. */
    fun observationOrder(windows: List<DeviceWindowState>): List<Int> = windows
        .filter { !it.excluded && (it.rootVisible || it.focused || it.active) }
        .sortedWith(compareByDescending<DeviceWindowState> { it.focused }.thenByDescending { it.active }.thenByDescending { it.layer })
        .map { it.id }

    /** Called only with visible windows on the selected Display; no hidden task APIs. */
    fun sameApp(active: DeviceWindowIdentity, candidate: DeviceWindowIdentity): Boolean {
        if (active.id == candidate.id) return true
        if (active.packageName.isBlank() || active.packageName != candidate.packageName || active.bounds.size != 4 || candidate.bounds.size != 4) return false
        val a = active.bounds; val b = candidate.bounds
        // A modal of the same app must still invalidate the obscured old window.
        // Related side-by-side panes may share a thin window border, not content.
        val overlap = (minOf(a[2], b[2]) - maxOf(a[0], b[0])).coerceAtLeast(0).toLong() *
            (minOf(a[3], b[3]) - maxOf(a[1], b[1])).coerceAtLeast(0)
        val area = minOf((a[2] - a[0]).toLong() * (a[3] - a[1]), (b[2] - b[0]).toLong() * (b[3] - b[1]))
        return area > 0 && overlap <= area / 100
    }
}
