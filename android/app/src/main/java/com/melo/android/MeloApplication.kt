package com.melo.android

import android.app.Application
import com.melo.android.chat.ChatEngine
import com.melo.android.data.Repository
import com.melo.android.device.DeviceAgent
import com.melo.android.network.UsageBudget
import com.melo.android.pet.PetPreferences

class MeloApplication : Application() {
    val organizer by lazy { com.melo.android.organizer.OrganizerRepository(this) }
    val repository by lazy { Repository(this) }
    val engine by lazy { ChatEngine(this, repository) }
    val deviceAgent by lazy { DeviceAgent(this, repository) }
    val petPreferences by lazy { PetPreferences(this) }
    private var started = 0
    /** Whether one of Melo's own screens is on the display now. */
    val visible get() = started > 0
    /** The conversation the person has in front of them now, if any. */
    var chatOnScreen: String? = null
    override fun onCreate() {
        super.onCreate()
        UsageBudget.initialize(this) { id -> repository.data.value.settings.connections.find { it.id == id } }
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: android.app.Activity) { started++ }
            override fun onActivityStopped(activity: android.app.Activity) { started = (started - 1).coerceAtLeast(0) }
            override fun onActivityCreated(activity: android.app.Activity, state: android.os.Bundle?) {}
            override fun onActivityResumed(activity: android.app.Activity) {}
            override fun onActivityPaused(activity: android.app.Activity) {}
            override fun onActivitySaveInstanceState(activity: android.app.Activity, state: android.os.Bundle) {}
            override fun onActivityDestroyed(activity: android.app.Activity) {}
        })
        // Do not eagerly load the WebView provider before native startup.
        // WebView 113+ derives debugging from the app's debuggable flag.
        engine.initialize()
        organizer.start()
    }
}
