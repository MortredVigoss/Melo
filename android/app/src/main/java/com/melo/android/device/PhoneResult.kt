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
 * A reply that ends while the user is elsewhere is not brought to the front (user decision
 * 2026-11-15: "完成任务后不要回到 Melo"). It is told as a notification with the whole reply, and after phone work
 * also as a notice over the app in front for a few seconds while the accessibility service is on. Tapping
 * either opens the conversation. On the lock screen the notification shows only that there is a reply.
 * A conversation has one notification at most, and it is taken back once that conversation is on the screen.
 */
object PhoneResult {
    private const val CHANNEL = "phone-result"
    private const val ID = 4300
    private const val NOTIFY = "phone-notify"

    fun title(outcome: String) = when (outcome) {
        "completed" -> "Melo · 完成"
        "partial" -> "Melo · 部分完成"
        "unverified" -> "Melo · 结果未核实"
        "blocked" -> "Melo · 未完成"
        "budget_exhausted" -> "Melo · 本次额度已用完"
        "needs_user" -> "Melo · 需要你"
        "cancelled" -> "Melo · 已停止"
        "failed" -> "Melo · 没有完成"
        else -> "Melo · 已结束"
    }
    /** The reply as plain text: Markdown marks are noise in a notice. */
    fun plain(reply: String) = reply.replace(Regex("(?m)^#{1,6}\\s*"), "").replace("**", "").replace(Regex("(?m)^\\s*[-*]\\s+"), "· ").replace(Regex("\\n{3,}"), "\n\n").trim()

    /**
     * Whether the end of a reply has to be announced. Not to someone who is looking at that conversation, not when
     * the desktop pet gives the answer itself, and not when Melo is in front and shows it in a dialog.
     */
    fun due(inDialog: Boolean, phoneWork: Boolean, meloVisible: Boolean, onScreen: Boolean, petAnswers: Boolean) = when {
        meloVisible && (onScreen || inDialog) -> false
        petAnswers -> phoneWork
        else -> true
    }

    fun show(context: Context, chatId: String, outcome: String, reply: String, overApp: Boolean) {
        val title = title(outcome)
        val body = plain(reply).ifBlank { "回复已保存在对话里。" }
        if (overApp) DeviceAccess.service?.let { service -> runCatching { service.notice(title, body, chatId) } }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "回复结果", NotificationManager.IMPORTANCE_DEFAULT).apply { description = "你没在看那段对话时，Melo 的回复完成了，或者没有完成" })
        val hidden = Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_melo).setContentTitle("Melo 有新回复").build()
        val notification = Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_melo).setContentTitle(title)
            .setContentText(body.lineSequence().firstOrNull().orEmpty()).setStyle(Notification.BigTextStyle().bigText(body.take(4000)))
            .setContentIntent(open(context, chatId)).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(hidden).build()
        runCatching { manager.notify("phone-result:$chatId", ID, notification) }
    }

    /** Opens the conversation, or the phone assistant page for a phone task that has none. */
    fun open(context: Context, chatId: String?): PendingIntent = PendingIntent.getActivity(context, chatId?.hashCode() ?: 403,
        Intent(context, MainActivity::class.java).apply { if (chatId != null) putExtra("melo_chat_id", chatId) else putExtra("melo_page", "device") }
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    /** The tag of the notifications the model posts itself during phone work. */
    fun notifyTag(chatId: String?) = if (chatId == null) NOTIFY else "$NOTIFY:$chatId"

    /** The person has [chatId] in front of them, or the phone assistant page when it is null: what was posted about it has been seen. */
    fun seen(context: Context, chatId: String?) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val tags = if (chatId == null) setOf(NOTIFY) else setOf("phone-result:$chatId", notifyTag(chatId))
        runCatching { manager.activeNotifications.filter { it.tag in tags }.forEach { manager.cancel(it.tag, it.id) } }
    }
}
