package com.melo.android

import com.melo.android.device.background.BackgroundProtocol
import org.junit.Assert.*
import org.junit.Test

class BackgroundProtocolTest {
    @Test fun onlyFixedOperationsAndTheCurrentRevisionAreAdmitted() {
        for (operation in listOf("probe", "self_check", "deliver")) assertTrue(BackgroundProtocol.validRequest(BackgroundProtocol.REVISION, operation))
        assertFalse(BackgroundProtocol.validRequest("melo-background-1", "deliver"))
        for (operation in listOf(null, "shell", "wipe", "create", "")) assertFalse(BackgroundProtocol.validRequest(BackgroundProtocol.REVISION, operation))
        assertFalse(BackgroundProtocol.validRequest(null, "probe"))
        assertFalse(BackgroundProtocol.validRequest("older-service", "probe"))
    }
    @Test fun aNormalAppUidCannotCertifyThePrivilegedChannel() {
        assertTrue(BackgroundProtocol.acceptedUid(2000)); assertTrue(BackgroundProtocol.acceptedUid(0))
        for (uid in listOf(-1, 1000, 10000, 10587)) assertFalse(BackgroundProtocol.acceptedUid(uid))
    }
    @Test fun ownerPackageAndTargetIdentityCannotBeGuessedByIndexAlone() {
        val owner = java.util.UUID.randomUUID().toString()
        assertTrue(BackgroundProtocol.validOwner(owner)); assertFalse(BackgroundProtocol.validOwner("next-task"))
        assertTrue(BackgroundProtocol.validPackage("com.example.app")); assertFalse(BackgroundProtocol.validPackage("com.example.app;sh"))
        assertTrue(BackgroundProtocol.sameTarget("same", "same")); assertFalse(BackgroundProtocol.sameTarget("old", "new"))
        assertFalse(BackgroundProtocol.sameTarget(null, null)); assertFalse(BackgroundProtocol.sameTarget("", ""))
    }
}
