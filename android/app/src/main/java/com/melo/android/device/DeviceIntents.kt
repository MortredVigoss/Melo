package com.melo.android.device

import android.content.Intent
import android.net.Uri
import android.provider.AlarmClock
import android.provider.Settings
import com.melo.android.data.*
import kotlinx.serialization.json.*

/**
 * A request the system can route to the app that handles it, instead of tapping through that app's
 * pages. Each kind only opens the handler with the request filled in: nothing here places a call,
 * sends a message or changes a setting by itself. Candidates are tried in order.
 */
internal object DeviceIntents {
    val settingsPages = mapOf(
        "home" to Settings.ACTION_SETTINGS, "wifi" to Settings.ACTION_WIFI_SETTINGS, "bluetooth" to Settings.ACTION_BLUETOOTH_SETTINGS,
        "network" to Settings.ACTION_WIRELESS_SETTINGS, "airplane" to Settings.ACTION_AIRPLANE_MODE_SETTINGS, "display" to Settings.ACTION_DISPLAY_SETTINGS,
        "sound" to Settings.ACTION_SOUND_SETTINGS, "battery" to Settings.ACTION_BATTERY_SAVER_SETTINGS, "location" to Settings.ACTION_LOCATION_SOURCE_SETTINGS,
        "date" to Settings.ACTION_DATE_SETTINGS, "storage" to Settings.ACTION_INTERNAL_STORAGE_SETTINGS, "nfc" to Settings.ACTION_NFC_SETTINGS,
        "apps" to Settings.ACTION_MANAGE_APPLICATIONS_SETTINGS, "app_details" to Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        "app_notifications" to Settings.ACTION_APP_NOTIFICATION_SETTINGS,
    )
    private const val MAPS = "com.google.android.apps.maps"
    private const val CHROME = "com.android.chrome"

    /** Only public http(s) URLs without credentials or private/loopback hosts may be opened via browser intent. */
    fun isSafeBrowserUrl(raw: String): Boolean {
        val text = raw.trim()
        if (text.isEmpty() || text.length > 2048 || text.any(Char::isWhitespace)) return false
        val uri = runCatching { java.net.URI(text) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme != "https" && scheme != "http") return false
        if (!uri.rawUserInfo.isNullOrEmpty()) return false
        val host = uri.host?.lowercase()?.trimEnd('.').orEmpty()
        if (host.isBlank()) return false
        if (host == "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host == "0.0.0.0" || host == "::1" || host == "[::1]") return false
        if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.")) return false
        val private172 = Regex("^172\\.(1[6-9]|2\\d|3[0-1])\\.").containsMatchIn(host)
        if (private172) return false
        val bareIp6 = host.removePrefix("[").removeSuffix("]")
        if (bareIp6 == "::1" || bareIp6.startsWith("fc") || bareIp6.startsWith("fd") || bareIp6.startsWith("fe80:")) return false
        return true
    }

    fun build(arguments: JsonObject): List<Intent> {
        fun int(name: String) = arguments.getValue(name).jsonPrimitive.int
        val message = arguments.text("message")
        return when (arguments.text("kind")) {
            "alarm" -> listOf(Intent(AlarmClock.ACTION_SET_ALARM).putExtra(AlarmClock.EXTRA_HOUR, int("hour")).putExtra(AlarmClock.EXTRA_MINUTES, int("minute"))
                .apply {
                    if (message.isNotBlank()) putExtra(AlarmClock.EXTRA_MESSAGE, message)
                    // 1 is Monday … 7 is Sunday; the clock app wants java.util.Calendar's day numbers (Sunday is 1).
                    (arguments["days"] as? JsonArray)?.let { days -> putExtra(AlarmClock.EXTRA_DAYS, ArrayList(days.map { it.jsonPrimitive.int % 7 + 1 }.distinct().sorted())) }
                })
            "calendar" -> {
                val begin = DeviceTimes.parse(arguments.text("begin"))!!
                val allDay = (arguments["all_day"] as? JsonPrimitive)?.booleanOrNull ?: begin.dateOnly
                val end = DeviceTimes.parse(arguments.text("end"))?.millis ?: (begin.millis + if (allDay) 86_400_000L else 3_600_000L)
                // Opens the calendar app's new-event page with the fields filled in; the user saves it there.
                listOf(Intent(Intent.ACTION_INSERT, android.provider.CalendarContract.Events.CONTENT_URI)
                    .putExtra(android.provider.CalendarContract.EXTRA_EVENT_BEGIN_TIME, begin.millis).putExtra(android.provider.CalendarContract.EXTRA_EVENT_END_TIME, end)
                    .putExtra(android.provider.CalendarContract.EXTRA_EVENT_ALL_DAY, allDay).putExtra(android.provider.CalendarContract.Events.TITLE, arguments.text("title"))
                    .apply {
                        if (arguments.text("location").isNotBlank()) putExtra(android.provider.CalendarContract.Events.EVENT_LOCATION, arguments.text("location"))
                        if (arguments.text("text").isNotBlank()) putExtra(android.provider.CalendarContract.Events.DESCRIPTION, arguments.text("text"))
                    })
            }
            "timer" -> listOf(Intent(AlarmClock.ACTION_SET_TIMER).putExtra(AlarmClock.EXTRA_LENGTH, int("seconds"))
                .apply { if (message.isNotBlank()) putExtra(AlarmClock.EXTRA_MESSAGE, message) })
            "dial" -> listOf(Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", arguments.text("number"), null)))
            "sms" -> listOf(Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(arguments.text("number")))).putExtra("sms_body", arguments.text("text")))
            "share" -> {
                val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, arguments.text("text"))
                listOf(if (arguments.text("package_name").isNotBlank()) send.setPackage(arguments.text("package_name")) else Intent.createChooser(send, null))
            }
            "navigate" -> {
                val destination = arguments.text("destination")
                val mode = mapOf("drive" to "driving", "walk" to "walking", "bike" to "bicycling", "transit" to "transit")[arguments.text("mode").ifBlank { "drive" }]
                // The route page, not navigation that starts at once: the app shows where it is going and waits
                // for Start (dsh-Go SystemApi NavUris opens the same page: amapuri://route/plan, baidumap://map/direction).
                val route = Uri.parse("https://www.google.com/maps/dir/?api=1").buildUpon().appendQueryParameter("destination", destination)
                    .appendQueryParameter("travelmode", mode).build()
                // Google Maps when it is installed; otherwise whichever map app takes a place search.
                listOf(Intent(Intent.ACTION_VIEW, route).setPackage(MAPS), Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=" + Uri.encode(destination))))
            }
            "settings" -> {
                val page = arguments.text("page").ifBlank { "home" }
                val intent = Intent(settingsPages.getValue(page))
                val app = arguments.text("package_name")
                if (page == "app_details") intent.data = Uri.fromParts("package", app, null)
                if (page == "app_notifications") intent.putExtra(Settings.EXTRA_APP_PACKAGE, app)
                listOf(intent)
            }
            "browser" -> {
                val url = arguments.text("url").trim()
                if (!isSafeBrowserUrl(url)) return emptyList()
                val view = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)
                val pkg = arguments.text("package_name")
                if (pkg.isNotBlank()) listOf(Intent(view).setPackage(pkg))
                else listOf(Intent(view).setPackage(CHROME), view)
            }
            else -> emptyList()
        }
    }
}
