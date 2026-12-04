package com.melo.android

import com.melo.android.pet.PetVoiceSession
import org.junit.Assert.*
import org.junit.Test

class PetVoiceSessionTest {
    @Test fun cancelledAndLateCallbacksCannotSubmitAnotherUtterance() {
        var n = 0
        val sessions = PetVoiceSession { "session-${++n}" }
        val old = sessions.begin()
        assertTrue(sessions.cancel(old))
        val current = sessions.begin()
        assertFalse(sessions.finish(old))
        assertTrue(sessions.accepts(current))
        assertTrue(sessions.finish(current))
        assertFalse(sessions.finish(current))
        assertFalse(sessions.accepts(current))
    }
    @Test fun replacingAndDestroyingARecorderInvalidatesItsCallbacks() {
        val sessions = PetVoiceSession()
        val first = sessions.begin()
        val second = sessions.begin()
        assertNotEquals(first, second)
        assertFalse(sessions.finish(first))
        sessions.clear()
        assertFalse(sessions.finish(second))
    }
}
