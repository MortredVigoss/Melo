package com.melo.android

import com.melo.android.device.PhoneTaskBridgeService
import java.security.MessageDigest
import org.junit.Assert.*
import org.junit.Test

/** The voice handoff serves only an allow-listed package whose single signer matches the pinned certificate digest. */
class PhoneTaskBridgeTest {
    private val cert = "fixture-certificate".toByteArray()
    private val pin = MessageDigest.getInstance("SHA-256").digest(cert).joinToString("") { "%02X".format(it) }
    private val allowed = mapOf("fixture.voice" to pin)

    @Test fun pinnedSignerIsTrusted() {
        assertTrue(PhoneTaskBridgeService.trusted(allowed, "fixture.voice", false, listOf("old".toByteArray(), cert)))
    }

    @Test fun otherCertificateIsRejected() {
        assertFalse(PhoneTaskBridgeService.trusted(allowed, "fixture.voice", false, listOf("someone-else".toByteArray())))
    }

    @Test fun unlistedPackageIsRejectedEvenWithTheRightCertificate() {
        assertFalse(PhoneTaskBridgeService.trusted(allowed, "fixture.other", false, listOf(cert)))
    }

    @Test fun multipleSignersAreRejected() {
        assertFalse(PhoneTaskBridgeService.trusted(allowed, "fixture.voice", true, listOf(cert)))
    }

    @Test fun shippedPinIsAnUpperCaseSha256() {
        val shipped = PhoneTaskBridgeService.ALLOWED.getValue("dev.andrewzhou.voice")
        assertTrue(Regex("[0-9A-F]{64}").matches(shipped))
    }
}
