package com.melo.android

import android.os.SystemClock

/**
 * Waits until [check] holds once. A condition that was seen is not asked again: many of them, such as
 * a clip that plays or a window in front, are true for a moment only, and a second look right after
 * the first could fail a test whose condition had been met.
 */
internal fun waitUntil(timeoutMs: Long, failure: () -> String = { "Condition not reached" }, check: () -> Boolean) {
    val end = SystemClock.elapsedRealtime() + timeoutMs
    while (!check()) {
        if (SystemClock.elapsedRealtime() >= end) throw AssertionError(failure())
        SystemClock.sleep(80)
    }
}
