package com.melo.android.device.background

import android.app.KeyguardManager
import android.content.Context
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.media.ImageReader
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.Parcel
import android.os.Process
import android.os.PowerManager

/**
 * Loaded by Shizuku as a UserService, not an Android Service component. Runs with shell/root UID.
 * Stage one: probe and create/release a display, only after a person's explicit self-check action.
 */
class BackgroundService(private val context: Context) : Binder() {
    private val runtime by lazy { BackgroundDisplayRuntime(context) }
    private val appUid = context.applicationInfo.uid
    init { attachInterface(null, BackgroundProtocol.DESCRIPTOR) }

    override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
        if (code == INTERFACE_TRANSACTION) { reply?.writeString(BackgroundProtocol.DESCRIPTOR); return true }
        if (code != BackgroundProtocol.EXECUTE && code != BackgroundProtocol.SHIZUKU_DESTROY) return super.onTransact(code, data, reply, flags)
        if (getCallingUid() != appUid && getCallingUid() != Process.myUid()) throw SecurityException("caller_uid")
        if (code == BackgroundProtocol.SHIZUKU_DESTROY) { Process.killProcess(Process.myPid()); return true }
        data.enforceInterface(BackgroundProtocol.DESCRIPTOR)
        val request = data.readBundle(javaClass.classLoader) ?: Bundle()
        val result = if (!BackgroundProtocol.validRequest(request.getString("revision"), request.getString("op"))) failure("invalid_request")
            else synchronized(this) {
                val identity = clearCallingIdentity()
                try { execute(request) }
                catch (error: Exception) { failure("system_api_unavailable").apply { putString("exceptionType", error.javaClass.simpleName) } }
                finally { restoreCallingIdentity(identity) }
            }
        reply?.writeNoException(); reply?.writeBundle(result)
        return true
    }

    private fun execute(request: Bundle): Bundle {
        val operation = request.getString("op").orEmpty()
        if (!BackgroundProtocol.acceptedUid(Process.myUid())) return failure("unexpected_uid")
        if (operation == "probe") return receipt()
        if (Build.VERSION.SDK_INT < 34) return failure("android_version")
        if (context.getSystemService(KeyguardManager::class.java).isKeyguardLocked || !context.getSystemService(PowerManager::class.java).isInteractive)
            if (operation != "release") return failure("locked")
        if (operation != "self_check") return runtime.execute(request)
        // Access services as the shell package when running under shell UID. No secure display flag.
        val owner = if (Process.myUid() == 2000) context.createPackageContext("com.android.shell", Context.CONTEXT_IGNORE_SECURITY) else context
        val manager = owner.getSystemService(DisplayManager::class.java)
        val names = listOf("PUBLIC", "OWN_CONTENT_ONLY", "SUPPORTS_TOUCH", "DESTROY_CONTENT_ON_REMOVAL", "TRUSTED", "OWN_FOCUS", "STEAL_TOP_FOCUS_DISABLED")
        val displayFlags = names.fold(0) { value, name -> value or DisplayManager::class.java.getDeclaredField("VIRTUAL_DISPLAY_FLAG_$name").getInt(null) }
        val reader = ImageReader.newInstance(360, 800, PixelFormat.RGBA_8888, 2)
        try {
            val display = manager.createVirtualDisplay("melo-background-check", 360, 800, 320, reader.surface, displayFlags)
                ?: return failure("display_creation_failed")
            try { return receipt().apply { putInt("displayId", display.display.displayId); putBoolean("created", true) } }
            finally { display.release() }
        } finally { reader.close() }
    }

    private fun receipt() = Bundle().apply { putBoolean("ok", true); putString("revision", BackgroundProtocol.REVISION); putInt("uid", Process.myUid()) }
    private fun failure(code: String) = receipt().apply { putBoolean("ok", false); putString("code", code) }
}
