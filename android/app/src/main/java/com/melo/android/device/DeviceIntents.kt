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

    /** Validate the public URL syntax without resolving hostnames on the UI thread. */
    fun isSafeBrowserUrl(raw: String): Boolean {
        val text = raw.trim()
        if (text.isEmpty() || text.length > 2048 || text.any { it.isWhitespace() || it.isISOControl() }) return false
        val uri = runCatching { java.net.URI(text) }.getOrNull() ?: return false
        if (uri.scheme?.lowercase() !in setOf("https", "http") || uri.rawUserInfo != null ||
            (uri.port != -1 && uri.port !in 1..65535)) return false
        val host = uri.host?.lowercase()?.removeSuffix(".") ?: return false
        val literal = when {
            host.startsWith("[") && host.endsWith("]") -> {
                val ip = host.removeSurrounding("[", "]")
                if (':' !in ip || '%' in ip) return false
                runCatching { java.net.InetAddress.getByName(ip) }.getOrNull() ?: return false
            }
            host.all { it.isDigit() || it == '.' } -> {
                val parts = host.split('.')
                if (parts.size != 4 || parts.any { token -> token.toIntOrNull()?.let { n -> n in 0..255 && n.toString() == token } != true }) return false
                java.net.InetAddress.getByAddress(parts.map { it.toInt().toByte() }.toByteArray())
            }
            else -> {
                if (host.length > 253 || '.' !in host || host.endsWith('.') ||
                    host.substringAfterLast('.').matches(Regex("0x[0-9a-f]*|[0-9]+"))) return false
                return listOf(".localhost", ".local", ".internal", ".home.arpa", ".localdomain").none(host::endsWith)
            }
        }
        if (literal.isAnyLocalAddress || literal.isLoopbackAddress || literal.isSiteLocalAddress ||
            literal.isLinkLocalAddress || literal.isMulticastAddress) return false
        val bytes = literal.address
        val first = bytes[0].toInt() and 255
        val second = bytes[1].toInt() and 255
        return if (bytes.size == 4) first in 1..223 && !(first == 100 && second in 64..127) &&
            !(first == 198 && second in 18..19)
        else first in 0x20..0x3f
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
