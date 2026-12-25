package com.melo.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context

/**
 * Channels of the notices that stay up while Melo works (a running reply, the desktop pet). They are no news, so
 * they do not count in the launcher number. Android fixes that setting when a channel is created, and brings a
 * deleted channel back under its id as it was, so a phone that already has the former channel moves to a new id.
 * It keeps the importance the person chose there, also when that is off.
 */
object OngoingNotice {
    const val REPLY = "reply-ongoing"
    const val PET = "pet-ongoing"

    fun channel(context: Context, id: String, formerId: String, name: String, about: String): String {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(id) == null) {
            val importance = manager.getNotificationChannel(formerId)?.importance ?: NotificationManager.IMPORTANCE_LOW
            manager.createNotificationChannel(NotificationChannel(id, name, importance).apply { description = about; setShowBadge(false) })
        }
        // Android refuses while a foreground service still shows a notice there; the next start tries again.
        runCatching { manager.deleteNotificationChannel(formerId) }
        return id
    }
}
