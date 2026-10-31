package com.melo.android

import android.app.*
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.*
import android.widget.*

/** Owned Emulator fixture. Publishes real platform state; no audio, internet or media account. */
class MediaFixtureActivity : Activity() {
    private lateinit var session: MediaSession
    private val handler = Handler(Looper.getMainLooper())
    private var tick = 0
    private var playing = true
    private val notification = object : Runnable { override fun run() { publish(); handler.postDelayed(this, 700) } }
    private fun update() { session.setPlaybackState(PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE).setState(if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, 1000, if (playing) 1f else 0f).build()) }
    private fun publish() {
        // New posts (unlike silent notification updates) emit a real Accessibility event.
        // Alternate two owned fixture IDs so a task begun after Activity launch can observe it.
        val manager = getSystemService(NotificationManager::class.java)
        val id = 1451 + tick % 2
        manager.cancel(1451 + (tick + 1) % 2)
        manager.notify(id, Notification.Builder(this, "media-fixture").setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("Episode 2").setContentText("Fixture ${tick++}").setTicker("Fixture $tick").setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken)).setOngoing(true).build())
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        playing = intent.getBooleanExtra("playing", true)
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("media-fixture", "Local playback fixture", NotificationManager.IMPORTANCE_LOW))
        session = MediaSession(this, "Melo playback fixture")
        session.setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "Episode 2").putString(MediaMetadata.METADATA_KEY_ARTIST, "Fixture Creator").build())
        session.isActive = true; update()
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(40, 180, 40, 40) }
        column.addView(TextView(this).apply { text = "Episode 2"; textSize = 24f })
        val marker = TextView(this).apply { text = "Controls hidden" }
        val expose = intent.getBooleanExtra("controls", false)
        val control = Button(this).apply {
            text = if (expose) if (playing) "暂停" else "播放" else "Reveal controls"
            setOnClickListener {
                if (text.toString() == "播放") playing = true
                else if (text.toString() == "暂停") playing = false
                text = if (playing) "暂停" else "播放"; marker.text = "Controls revealed"; update(); publish()
            }
        }
        column.addView(marker); column.addView(control); setContentView(column)
        handler.post(notification)
    }
    override fun onDestroy() { handler.removeCallbacks(notification); session.release(); getSystemService(NotificationManager::class.java).apply { cancel(1451); cancel(1452) }; super.onDestroy() }
}
