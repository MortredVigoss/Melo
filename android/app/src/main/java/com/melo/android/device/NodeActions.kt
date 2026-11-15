package com.melo.android.device

import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo

/** Offered native actions, not an authorization grant and not an inference from a widget's role. */
object NodeActions {
    private val names = listOf("click", "long_click", "focus", "set_text", "submit")

    fun available(offered: Set<String>, editable: Boolean, enabled: Boolean, secret: Boolean): List<String> =
        if (!enabled || secret) emptyList() else names.filter { it in offered && (editable || it in setOf("click", "long_click")) }

    fun read(node: AccessibilityNodeInfo, secret: Boolean = node.isPassword): List<String> {
        val ids = node.actionList.map { it.id }.toSet()
        val offered = buildSet {
            if (AccessibilityNodeInfo.ACTION_CLICK in ids) add("click")
            if (AccessibilityNodeInfo.ACTION_LONG_CLICK in ids) add("long_click")
            if (AccessibilityNodeInfo.ACTION_FOCUS in ids) add("focus")
            if (AccessibilityNodeInfo.ACTION_SET_TEXT in ids) add("set_text")
            if (Build.VERSION.SDK_INT >= 30 && AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id in ids) add("submit")
        }
        return available(offered, node.isEditable, node.isEnabled, secret)
    }
}
