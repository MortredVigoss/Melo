package com.melo.android.device

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import com.melo.android.MainActivity
import com.melo.android.R

/**
 * A reply that ends while the user is in another app is not brought to the front (user decision
 * 2026-11-15: "完成任务后不要回到 Melo"). It is shown where the user is: a notice over that app for a few
 * seconds while the accessibility service is on, and a notification with the whole reply. Tapping
 * either opens the conversation. On the lock screen the notification shows only that there is a reply.
 */
object PhoneResult {
    private const val CHANNEL = "phone-result"

    fun title(outcome: String) = when (outcome) {
        "completed" -> "Melo · 完成"
        "needs_user" -> "Melo · 需要你"
        "cancelled" -> "Melo · 已停止"
        else -> "Melo · 已结束"
    }
    /** The reply as plain text: Markdown marks are noise in a notice. */
    fun plain(reply: String) = reply.replace(Regex("(?m)^#{1,6}\\s*"), "").replace("**", "").replace(Regex("(?m)^\\s*[-*]\\s+"), "· ").replace(Regex("\\n{3,}"), "\n\n").trim()

    fun show(context: Context, chatId: String, outcome: String, reply: String) {
        val title = title(outcome)
        val body = plain(reply).ifBlank { "回复已保存在对话里。" }
        DeviceAccess.service?.let { service -> runCatching { service.notice(title, body, chatId) } }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "手机任务结果", NotificationManager.IMPORTANCE_DEFAULT).apply { description = "在别的 App 里时，Melo 回复了什么" })
        val open = PendingIntent.getActivity(context, chatId.hashCode(), Intent(context, MainActivity::class.java).putExtra("melo_chat_id", chatId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val hidden = Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_melo).setContentTitle("Melo 有新回复").build()
        val notification = Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_melo).setContentTitle(title)
            .setContentText(body.lineSequence().firstOrNull().orEmpty()).setStyle(Notification.BigTextStyle().bigText(body.take(4000)))
            .setContentIntent(open).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(hidden).build()
        runCatching { manager.notify("phone-result:$chatId", 4300, notification) }
    }
}
