package com.melo.android.device

import android.app.Notification
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Build
import android.view.accessibility.AccessibilityEvent
import kotlinx.serialization.json.*

/** Read-only media token for the active task's foreground app. No notification text is retained. */
internal class DeviceMediaState(private val context: Context) {
    private var expectedPackage = ""
    private var controller: MediaController? = null
    private var activeSessionsDenied = false
    fun clear() { expectedPackage = ""; controller = null }
    fun select(packageName: String) {
        if (expectedPackage == packageName) return
        expectedPackage = packageName; controller = null
        if (packageName.isBlank() || activeSessionsDenied) return
        try { controller = context.getSystemService(MediaSessionManager::class.java).getActiveSessions(null).singleOrNull { it.packageName == packageName } }
        catch (_: SecurityException) { activeSessionsDenied = true }
        catch (_: Exception) { }
    }
    fun notification(event: AccessibilityEvent) {
        if (expectedPackage.isBlank() || event.packageName?.toString() != expectedPackage) return
        runCatching {
            val notification = event.parcelableData as? Notification ?: return
            val token = if (Build.VERSION.SDK_INT >= 33) notification.extras.getParcelable(Notification.EXTRA_MEDIA_SESSION, MediaSession.Token::class.java)
                else { @Suppress("DEPRECATION") notification.extras.getParcelable<MediaSession.Token>(Notification.EXTRA_MEDIA_SESSION) }
            val candidate = token?.let { MediaController(context, it) } ?: return
            if (candidate.packageName == expectedPackage) controller = candidate
        }
    }
    fun snapshot(packageName: String, nodes: JsonArray): JsonObject {
        select(packageName)
        val native = runCatching {
            val c = controller?.takeIf { it.packageName == packageName } ?: return@runCatching null
            val state = c.playbackState ?: return@runCatching null
            val metadata = c.metadata ?: return@runCatching null
            val title = metadata.getString(MediaMetadata.METADATA_KEY_TITLE)?.take(300).orEmpty()
            if (title.isBlank()) return@runCatching null
            buildJsonObject {
                put("state", when { state.state == PlaybackState.STATE_PLAYING && state.playbackSpeed > 0 -> "playing"; state.state == PlaybackState.STATE_PAUSED -> "paused"; else -> "unknown" })
                put("source", "media_session"); put("package_name", packageName); put("title", title)
                put("artist", metadata.getString(MediaMetadata.METADATA_KEY_ARTIST)?.take(200).orEmpty()); put("position_ms", state.position)
            }
        }.getOrNull()
        return native ?: DevicePlayback.fromNodes(nodes, packageName)
    }
}
