package com.melo.android

import android.os.Bundle
import android.os.Parcel
import androidx.test.core.app.ApplicationProvider
import com.melo.android.device.background.BackgroundProtocol
import com.melo.android.device.background.BackgroundService
import org.junit.Assert.*
import org.junit.Test

/** Binder framing in the ordinary app process must never claim that the privileged channel is ready. */
class BackgroundBinderFlowTest {
    private fun call(operation: String, revision: String = BackgroundProtocol.REVISION): Bundle {
        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        val binder = BackgroundService(app)
        val data = Parcel.obtain(); val reply = Parcel.obtain()
        try {
            data.writeInterfaceToken(BackgroundProtocol.DESCRIPTOR)
            data.writeBundle(Bundle().apply { putString("op", operation); putString("revision", revision) })
            assertTrue(binder.transact(BackgroundProtocol.EXECUTE, data, reply, 0))
            reply.readException()
            return reply.readBundle(javaClass.classLoader)!!
        } finally { data.recycle(); reply.recycle() }
    }
    @Test fun appProcessCannotCreateABackgroundDisplayOrClaimAValidProbe() {
        for (operation in listOf("probe", "self_check")) {
            val receipt = call(operation)
            assertFalse(receipt.getBoolean("ok")); assertEquals("unexpected_uid", receipt.getString("code"))
            assertFalse(receipt.containsKey("displayId")); assertFalse(receipt.getBoolean("created"))
        }
    }
    @Test fun arbitraryOperationsAndOtherProtocolRevisionsAreRefusedBeforeAnEffect() {
        for (receipt in listOf(call("launch"), call("shell"), call("self_check", "old"))) {
            assertFalse(receipt.getBoolean("ok")); assertEquals("invalid_request", receipt.getString("code"))
            assertFalse(receipt.containsKey("displayId"))
        }
    }
}
