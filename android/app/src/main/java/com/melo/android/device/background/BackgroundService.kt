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
                catch (error: Exception) { failure("system_api_unavailable").apply {
                    val api = error as? BackgroundApiFailure
                    putString("exceptionType", api?.original?.javaClass?.simpleName ?: error.javaClass.simpleName)
                    api?.let {
                        putString("stage", it.stage)
                        // Fixed, input-free self-check APIs only. Never expose an arbitrary task's exception message.
                        if (request.getString("op") == "self_check") putString("detail", it.detail())
                    }
                } }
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
        if (BackgroundApiFailure.at("keyguard") { context.getSystemService(KeyguardManager::class.java).isKeyguardLocked } ||
            !BackgroundApiFailure.at("power") { context.getSystemService(PowerManager::class.java).isInteractive })
            if (operation != "release") return failure("locked")
        if (operation != "self_check") return runtime.execute(request)
        // Access services as the shell package when running under shell UID. No secure display flag.
        val owner = BackgroundApiFailure.at("shell_context") { if (Process.myUid() == 2000) context.createPackageContext("com.android.shell", Context.CONTEXT_IGNORE_SECURITY) else context }
        val manager = BackgroundApiFailure.at("display_service") { owner.getSystemService(DisplayManager::class.java) }
        val names = listOf("PUBLIC", "OWN_CONTENT_ONLY", "SUPPORTS_TOUCH", "DESTROY_CONTENT_ON_REMOVAL", "TRUSTED", "OWN_FOCUS", "STEAL_TOP_FOCUS_DISABLED")
        val displayFlags = BackgroundApiFailure.at("display_flags") { names.fold(0) { value, name -> value or DisplayManager::class.java.getDeclaredField("VIRTUAL_DISPLAY_FLAG_$name").getInt(null) } }
        val reader = BackgroundApiFailure.at("image_reader") { ImageReader.newInstance(360, 800, PixelFormat.RGBA_8888, 2) }
        return BackgroundApiFailure.withCleanup("reader_release", { reader.close() }) {
            val display = BackgroundApiFailure.at("display_create") { manager.createVirtualDisplay("melo-background-check", 360, 800, 320, reader.surface, displayFlags) }
                ?: return@withCleanup failure("display_creation_failed")
            BackgroundApiFailure.withCleanup("display_release", { display.release() }) {
                receipt().apply { putInt("displayId", BackgroundApiFailure.at("display_id") { display.display.displayId }); putBoolean("created", true) }
            }
        }
    }

    private fun receipt() = Bundle().apply { putBoolean("ok", true); putString("revision", BackgroundProtocol.REVISION); putInt("uid", Process.myUid()); putBoolean("mainLooper", android.os.Looper.getMainLooper() != null) }
    private fun failure(code: String) = receipt().apply { putBoolean("ok", false); putString("code", code) }
}
