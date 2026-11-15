package com.melo.android

import android.os.Bundle
import android.os.Parcel
import androidx.test.core.app.ApplicationProvider
import com.melo.android.device.background.BackgroundProtocol
import com.melo.android.device.shell.*
import org.junit.Assert.*
import org.junit.Test

class ShellBinderFlowTest {
    private fun call(operation: String, revision: String = ShellPolicy.REVISION): Bundle {
        val binder = ShellService(ApplicationProvider.getApplicationContext<MeloApplication>())
        val data = Parcel.obtain(); val reply = Parcel.obtain()
        try {
            data.writeInterfaceToken(ShellPolicy.DESCRIPTOR)
            data.writeBundle(Bundle().apply { putString("op", operation); putString("revision", revision); putString("command", "printf fixture") })
            assertTrue(binder.transact(BackgroundProtocol.EXECUTE, data, reply, 0)); reply.readException()
            return reply.readBundle(javaClass.classLoader)!!
        } finally { data.recycle(); reply.recycle() }
    }
    @Test fun ordinaryAppUidCannotClaimAChannelOrStartACommand() {
        for (op in listOf("probe", "start", "poll", "cancel")) {
            val result = call(op)
            assertFalse(result.getBoolean("ok")); assertFalse(result.getBoolean("started")); assertEquals("unexpected_uid", result.getString("code"))
        }
    }
    @Test fun arbitraryVerbOrOldProtocolIsRefusedBeforeStarting() {
        for (result in listOf(call("launch"), call("start", "old"))) {
            assertFalse(result.getBoolean("started")); assertEquals("invalid_request", result.getString("code"))
        }
    }
}
