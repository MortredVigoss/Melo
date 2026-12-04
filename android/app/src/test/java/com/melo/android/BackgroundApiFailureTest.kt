package com.melo.android

import com.melo.android.device.background.BackgroundApiFailure
import org.junit.Assert.*
import org.junit.Test

class BackgroundApiFailureTest {
    @Test fun preservesTheFailingStageAndDoesNotRelabelTheRootException() {
        val error = runCatching { BackgroundApiFailure.at("power") { throw IllegalStateException("framework not initialized") } }.exceptionOrNull() as BackgroundApiFailure
        assertEquals("power", error.stage); assertTrue(error.original is IllegalStateException)
        assertEquals("framework not initialized", error.detail())
    }
    @Test fun reflectionIsUnwrappedAndDetailsAreBoundedPlainText() {
        val error = BackgroundApiFailure("display_flags", java.lang.reflect.InvocationTargetException(IllegalStateException("first\n\u202elast " + "x".repeat(500))))
        assertTrue(error.original is IllegalStateException)
        assertEquals(240, error.detail().length); assertTrue(error.detail().startsWith("first last "))
        assertFalse(error.detail().contains('\n')); assertFalse(error.detail().contains('\u202e'))
    }
    @Test fun cleanupRunsExactlyOnceAndPreservesTheOriginalFailure() {
        var released = 0
        val error = runCatching {
            BackgroundApiFailure.withCleanup("reader_release", { released++; throw IllegalArgumentException("close failed") }) {
                BackgroundApiFailure.at("display_create") { throw IllegalStateException("create failed") }
            }
        }.exceptionOrNull() as BackgroundApiFailure
        assertEquals(1, released); assertEquals("display_create", error.stage)
        assertEquals("create failed", error.detail()); assertEquals(1, error.suppressed.size)
        assertEquals("reader_release", (error.suppressed.single() as BackgroundApiFailure).stage)
    }
    @Test fun cleanupFailureAfterSuccessIsNotReportedAsSuccess() {
        var released = 0
        val error = runCatching {
            BackgroundApiFailure.withCleanup("display_release", { released++; throw IllegalStateException("release failed") }) { true }
        }.exceptionOrNull() as BackgroundApiFailure
        assertEquals(1, released); assertEquals("display_release", error.stage)
        assertEquals("release failed", error.detail())
    }
    @Test fun successfulCleanupPreservesResultsAndErrorsWithoutInventingFailures() {
        var released = 0
        assertEquals(42, BackgroundApiFailure.withCleanup("reader_release", { released++ }) { 42 })
        val original = IllegalStateException("original")
        val error = runCatching { BackgroundApiFailure.withCleanup("reader_release", { released++ }) { throw original } }.exceptionOrNull()
        assertSame(original, error); assertEquals(2, released); assertTrue(error!!.suppressed.isEmpty())
    }
}
