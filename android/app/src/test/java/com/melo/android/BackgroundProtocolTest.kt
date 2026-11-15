package com.melo.android

import com.melo.android.device.background.BackgroundProtocol
import org.junit.Assert.*
import org.junit.Test

class BackgroundProtocolTest {
    @Test fun onlyFixedOperationsAndTheCurrentRevisionAreAdmitted() {
        for (operation in listOf("probe", "self_check")) assertTrue(BackgroundProtocol.validRequest(BackgroundProtocol.REVISION, operation))
        for (operation in listOf(null, "shell", "launch", "create", "")) assertFalse(BackgroundProtocol.validRequest(BackgroundProtocol.REVISION, operation))
        assertFalse(BackgroundProtocol.validRequest(null, "probe"))
        assertFalse(BackgroundProtocol.validRequest("older-service", "probe"))
    }
    @Test fun aNormalAppUidCannotCertifyThePrivilegedChannel() {
        assertTrue(BackgroundProtocol.acceptedUid(2000)); assertTrue(BackgroundProtocol.acceptedUid(0))
        for (uid in listOf(-1, 1000, 10000, 10587)) assertFalse(BackgroundProtocol.acceptedUid(uid))
    }
}
