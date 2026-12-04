package com.melo.android.device.background

import android.os.IBinder

/** Reads the same authority as KeyguardManager without constructing its unrelated app-lifecycle dependencies. */
internal object BackgroundLockState {
    fun isLocked(): Boolean {
        val binder = Class.forName("android.os.ServiceManager")
            .getMethod("getService", String::class.java).invoke(null, "window") as? IBinder
            ?: throw IllegalStateException("window_service_unavailable")
        val manager = Class.forName("android.view.IWindowManager\$Stub")
            .getMethod("asInterface", IBinder::class.java).invoke(null, binder)
            ?: throw IllegalStateException("window_interface_unavailable")
        return Class.forName("android.view.IWindowManager").getMethod("isKeyguardLocked")
            .invoke(manager) as? Boolean ?: throw IllegalStateException("invalid_keyguard_reply")
    }
}
