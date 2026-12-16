package com.melo.android.device

import com.melo.android.data.text
import kotlinx.serialization.json.*

/**
 * Inspect structure first; a container caption alone does not expose controls.
 * Also auto-attaches a compact SoM screenshot on sparse or WebView-heavy screens
 * where accessibility trees omit main page content (e.g. Chrome back-cache, hybrid apps, maps).
 */
object ObservationPolicy {
    private val BROWSER_PACKAGES = setOf(
        "com.android.chrome",
        "com.chrome.beta",
        "com.chrome.dev",
        "org.mozilla.firefox",
        "com.microsoft.emmx",
        "com.brave.browser",
        "com.sec.android.app.sbrowser",
        "com.opera.browser",
    )

    fun needsScreenshot(nodes: JsonArray, requested: Boolean = false, packageName: String = ""): Boolean {
        if (requested) return true
        val objects = nodes.mapNotNull { it as? JsonObject }
        val hasReadableControl = objects.any { node ->
            val enabled = node["enabled"]?.jsonPrimitive?.booleanOrNull != false
            val label = node.text("text").isNotBlank() || node.text("description").isNotBlank() || node.text("view_id").isNotBlank()
            node.text("text").isNotBlank() || enabled && (node["editable"]?.jsonPrimitive?.booleanOrNull == true || label && node["clickable"]?.jsonPrimitive?.booleanOrNull == true)
        }
        if (!hasReadableControl) return true

        // Sparse WebView / browser body detection: Chrome toolbars have ~4-6 chrome widgets
        // (URL bar, New tab, More options) even when the actual web page body has 0 accessibility nodes.
        val isBrowserOrWebView = packageName in BROWSER_PACKAGES || objects.any { it.text("class_name").contains("WebView", ignoreCase = true) }
        if (isBrowserOrWebView) {
            // Do not broaden passive capture while a user is editing a form.
            if (objects.any { it["editable"] == JsonPrimitive(true) && it["focused"] == JsonPrimitive(true) }) return false
            val contentNodes = objects.count { node ->
                val text = node.text("text")
                val viewId = node.text("view_id")
                val isBrowserChrome = viewId.contains("url_bar") || viewId.contains("toolbar") || viewId.contains("tab_switcher") || viewId.contains("menu_button") || viewId.contains("home_button")
                !isBrowserChrome && text.isNotBlank() && node["editable"]?.jsonPrimitive?.booleanOrNull != true
            }
            if (contentNodes < 3) return true
        }
        return false
    }
}
