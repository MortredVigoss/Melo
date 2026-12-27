package com.melo.android.organizer

import android.Manifest
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.melo.android.MainActivity
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

/** OS scheduling is reconciled from persisted revisions, never from a running chat. */
class ReminderEngine(private val context: Context, private val repository: OrganizerRepository) {
    private val mutex = Mutex()
    private val alarms get() = context.getSystemService(AlarmManager::class.java)
    private val notifications get() = context.getSystemService(NotificationManager::class.java)
    data class Capability(val notifications: Boolean, val exact: Boolean, val fullScreen: Boolean, val normalChannel: Boolean, val alarmChannel: Boolean) {
        fun json() = buildJsonObject { put("notifications", notifications); put("exact", exact); put("fullScreen", fullScreen); put("normalChannel", normalChannel); put("alarmChannel", alarmChannel) }
    }
    // Revision and time distinguish a replacement or snooze using the same stable notification ID.
    internal fun recoverClaims(state: OrganizerData): OrganizerData {
        if (state.deliveries.none { it.status == "received" || it.status == "ringing" }) return state
        val visible = runCatching {
            notifications.activeNotifications.mapNotNull { notice ->
                val receipt = notice.notification.extras
                val key = receipt.getString(RECEIPT_KEY) ?: return@mapNotNull null
                if (notice.id != notificationId(key)) return@mapNotNull null
                Posted(key, receipt.getInt(RECEIPT_REVISION), receipt.getLong(RECEIPT_TIME))
            }.toSet()
        }.getOrDefault(emptySet())
        return recoverClaims(state, visible)
    }

    fun channels() {
        notifications.createNotificationChannel(NotificationChannel(NORMAL, "待办与日程", NotificationManager.IMPORTANCE_HIGH).apply { description = "到期提醒、声音与振动"; enableVibration(true) })
        notifications.createNotificationChannel(NotificationChannel(ALARM, "闹钟式提醒", NotificationManager.IMPORTANCE_HIGH).apply { description = "用户选择的持续响铃提醒"; enableVibration(true); setSound(null, null) })
    }
    fun capability(): Capability {
        channels()
        return Capability(NotificationManagerCompat.from(context).areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED), Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms(), Build.VERSION.SDK_INT < 34 || notifications.canUseFullScreenIntent(), notifications.getNotificationChannel(NORMAL)?.importance != NotificationManager.IMPORTANCE_NONE, notifications.getNotificationChannel(ALARM)?.importance != NotificationManager.IMPORTANCE_NONE)
    }
    suspend fun reconcile() = mutex.withLock {
        repository.initialize(); channels()
        val now = System.currentTimeMillis(); val state = repository.data.value
        val allowed = repository.systemAllowed()
        val plans = schedule(state, now, allowed).map { it.copy(scheduledAt = now) }
        repository.update { current -> current.copy(planned = plans) }
        fun retract(key: String) {
            notifications.cancel(notificationId(key))
            // Stop an active alert when its owner was edited/completed/deleted.
            if (ReminderService.activeKey == key) context.startService(Intent(context, ReminderService::class.java).setAction("stop"))
        }
        for (old in state.planned) if (owner(state, old.key, allowed)?.plan?.revision != old.revision) { alarms.cancel(pending(old)); retract(old.key) }
        // The system lists a notification a moment after it was posted, so a delivery of the last seconds counts as shown.
        val shown = notifications.activeNotifications.mapTo(mutableSetOf()) { it.id }
        for (delivery in state.deliveries) if ((notificationId(delivery.key) in shown || delivery.at > now - 10_000 || ReminderService.activeKey == delivery.key) && outdated(state, delivery, now, allowed)) retract(delivery.key)
        for (plan in plans) {
            if (state.deliveries.any { it.key == plan.key && it.revision == plan.revision && it.fireAt == plan.fireAt && it.status in setOf("received", "ringing") }) continue
            try {
                if (plan.mode == "alarm" && capability().exact) alarms.setAlarmClock(AlarmManager.AlarmClockInfo(plan.fireAt.coerceAtLeast(now + 500), openPage(plan.kind)), pending(plan))
                else if (capability().exact) alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, plan.fireAt.coerceAtLeast(now + 500), pending(plan))
                else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, plan.fireAt.coerceAtLeast(now + 500), pending(plan))
            } catch (_: SecurityException) { alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, plan.fireAt.coerceAtLeast(now + 500), pending(plan)) }
        }
    }
    private fun pending(plan: PlannedReminder): PendingIntent = PendingIntent.getBroadcast(context, 0, Intent(context, ReminderReceiver::class.java).setAction("fire").setData(Uri.parse("melo-organizer://alarm/" + Uri.encode(plan.key))).putExtra("key", plan.key).putExtra("revision", plan.revision).putExtra("fireAt", plan.fireAt), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    fun openPage(kind: String): PendingIntent = PendingIntent.getActivity(context, if (kind == "todo") 401 else 402, Intent(context, MainActivity::class.java).putExtra("melo_page", if (kind == "todo") "todo" else "calendar").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    fun action(plan: PlannedReminder, action: String): PendingIntent = PendingIntent.getBroadcast(context, 0, Intent(context, ReminderReceiver::class.java).setAction(action).setData(Uri.parse("melo-organizer://$action/" + Uri.encode(plan.key))).putExtra("key", plan.key).putExtra("revision", plan.revision).putExtra("fireAt", plan.fireAt).putExtra("ownerId", plan.ownerId).putExtra("kind", plan.kind), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    fun notification(plan: PlannedReminder, strong: Boolean): Notification {
        val builder = NotificationCompat.Builder(context, if (strong) ALARM else NORMAL).setSmallIcon(android.R.drawable.ic_lock_idle_alarm).setContentTitle(plan.title).setContentText(detail(plan, strong, System.currentTimeMillis())).setContentIntent(openPage(plan.kind)).setCategory(if (strong) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_REMINDER).setPriority(NotificationCompat.PRIORITY_HIGH).setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setAutoCancel(!strong).setOngoing(strong).setDeleteIntent(action(plan,"dismiss")).addAction(0,"稍后 5 分钟",action(plan,"snooze5")).addAction(0,"稍后 10 分钟",action(plan,"snooze10")).addAction(0,if (plan.kind == "todo") "完成" else "关闭",action(plan,if (plan.kind == "todo") "complete" else "dismiss"))
        builder.setOnlyAlertOnce(true).addExtras(android.os.Bundle().apply {
            putString(RECEIPT_KEY, plan.key)
            putInt(RECEIPT_REVISION, plan.revision)
            putLong(RECEIPT_TIME, plan.fireAt)
        })
        if (strong && capability().fullScreen) {
            val activity = PendingIntent.getActivity(context, 0, Intent(context, AlarmActivity::class.java).setData(Uri.parse("melo-organizer://alert/" + Uri.encode(plan.key))).putExtra("key", plan.key), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            builder.setFullScreenIntent(activity, true)
        }
        return builder.build()
    }
    internal data class Posted(val key: String, val revision: Int, val fireAt: Long)

    companion object {
        private const val RECEIPT_KEY = "melo.reminder.key"
        private const val RECEIPT_REVISION = "melo.reminder.revision"
        private const val RECEIPT_TIME = "melo.reminder.fireAt"

        // A durable claim precedes NotificationManager.notify. It cannot prove that a
        // notice was posted. A ringing alarm, on the other hand, already started.
        internal fun recoverClaims(state: OrganizerData, visible: Set<Posted>): OrganizerData =
            state.copy(deliveries = state.deliveries.map { delivery ->
                if (delivery.status !in setOf("received", "ringing")) delivery
                else delivery.copy(status = when {
                    Posted(delivery.key, delivery.revision, delivery.fireAt) in visible -> "posted"
                    delivery.status == "ringing" -> "missed"
                    else -> "retry"
                })
            })

        const val NORMAL = "melo-organizer-reminders"; const val ALARM = "melo-organizer-alarms"; const val MAX_ARMED = 64
        fun notificationId(key: String) = 0x40000000 or (key.hashCode() and 0x0fffffff)
        /** From this long after its time a reminder is late: it is still delivered, and says when it was meant for. */
        const val LATE_MS = 120_000L
        fun late(fireAt: Long, deliveredAt: Long) = deliveredAt - fireAt > LATE_MS
        /** What a delivered reminder says under its title. */
        fun detail(plan: PlannedReminder, strong: Boolean, deliveredAt: Long) = when {
            late(plan.fireAt, deliveredAt) -> lateNote(plan.fireAt) + if (strong) " · 点击处理" else ""
            strong -> "闹钟式提醒 · 点击处理"
            else -> "待办与日程提醒"
        }
        fun lateNote(fireAt: Long) = "晚到的提醒，原定 " + formatOrganizerTime(fireAt)

        /** The reminder a key stands for, and when its event ends. A todo has no end. */
        internal data class Owner(val plan: PlannedReminder, val endAt: Long? = null)
        private fun reminder(todo: TodoItem) = PlannedReminder("todo:${todo.id}", todo.id, title = todo.title, fireAt = todo.remindAt!!, revision = todo.revision, mode = todo.reminderMode, kind = "todo")
        private fun reminder(event: CalendarEvent, row: CalendarOccurrence) = PlannedReminder("event:${row.id}", event.id, title = row.title, fireAt = row.startAt - (event.startAt - event.remindAt!!), revision = event.revision, mode = event.reminderMode, kind = "calendar")
        private fun reminder(source: CalendarSource, row: CalendarOccurrence) = PlannedReminder("event:${row.id}", row.eventId, row.sourceId, row.title, row.startAt - source.reminderMinutes * 60000L, row.revision + source.reminderMinutes + source.reminderMode.hashCode(), source.reminderMode, "calendar")
        private fun remindingSources(state: OrganizerData, systemCalendarAllowed: Boolean) = visibleCalendarSources(state, systemCalendarAllowed).filter { it.reminders }.associateBy { it.id }

        /** What [key] stands for now, however long ago its time was. Null once that is completed, deleted, moved or switched off. */
        internal fun owner(state: OrganizerData, key: String, systemCalendarAllowed: Boolean): Owner? {
            if (key.startsWith("todo:")) {
                val id = key.removePrefix("todo:")
                return state.core.todos.find { it.id == id && !it.completed && it.remindAt != null }?.let { Owner(reminder(it)) }
            }
            val occurrence = key.removePrefix("event:")
            state.external.find { it.id == occurrence }?.let { row -> return remindingSources(state, systemCalendarAllowed)[row.sourceId]?.let { Owner(reminder(it, row)) } }
            val startAt = occurrence.substringAfterLast(':').toLongOrNull() ?: return null
            val id = occurrence.substringBeforeLast(':')
            val event = state.core.events.find { it.id == id && it.remindAt != null } ?: return null
            return EventOccurrences.local(event, startAt, startAt + 1).find { it.id == occurrence }?.let { Owner(reminder(event, it), it.endAt) }
        }
        /** A notice goes once its owner changed, or once the event it announced is over. One that arrived after the event stays until the person deals with it. */
        internal fun outdated(state: OrganizerData, delivery: ReminderDelivery, now: Long, systemCalendarAllowed: Boolean): Boolean {
            val owner = owner(state, delivery.key, systemCalendarAllowed) ?: return true
            if (owner.plan.revision != delivery.revision) return true
            return owner.endAt != null && owner.endAt < now - LATE_MS && delivery.at < owner.endAt
        }
        /**
         * Reminders the person has not seen yet although their time has come, and snoozed ones. Android may run an
         * alarm an hour late, or days late after the phone was off, and the event may be over by then.
         */
        private fun unseen(state: OrganizerData, now: Long, systemCalendarAllowed: Boolean): List<PlannedReminder> {
            val missed = state.planned.filter { it.fireAt < now && state.deliveries.none { delivery -> delivery.key == it.key && delivery.revision == it.revision } }.mapNotNull { plan ->
                // Renaming it meanwhile does not take the reminder back; moving its time does.
                owner(state, plan.key, systemCalendarAllowed)?.plan?.takeIf { it.revision == plan.revision || it.fireAt == plan.fireAt }?.copy(fireAt = plan.fireAt)
            }
            val underway = state.deliveries.mapNotNull { delivery ->
                val resumeAt = when (delivery.status) {
                    "snoozed" -> delivery.snoozeUntil
                    "retry" -> delivery.fireAt
                    // An alert rings for two minutes at most.
                    "received", "ringing" -> delivery.fireAt.takeIf { maxOf(it, delivery.at) >= now - 2 * LATE_MS }
                    else -> null
                } ?: return@mapNotNull null
                owner(state, delivery.key, systemCalendarAllowed)?.plan?.takeIf { it.revision == delivery.revision }?.copy(fireAt = resumeAt)
            }
            return missed + underway
        }
        fun desired(state: OrganizerData, now: Long, systemCalendarAllowed: Boolean): List<PlannedReminder> {
            val until = now + 90L * 86400000
            val todos = state.core.todos.filter { !it.completed && it.remindAt != null }.map { reminder(it) }
            val local = state.core.events.filter { it.remindAt != null }.flatMap { event ->
                val lead = event.startAt - event.remindAt!!
                EventOccurrences.local(event, now - LATE_MS, until + lead).map { row -> reminder(event, row) }
            }
            val sources = remindingSources(state, systemCalendarAllowed)
            val external = state.external.mapNotNull { row -> sources[row.sourceId]?.let { source -> reminder(source, row) } }
            // The time a reminder was put off to, or was missed at, comes before the one its owner would give it now.
            return (unseen(state, now, systemCalendarAllowed) + todos + local + external).distinctBy { it.key }.filter { it.fireAt <= until }
        }
        /**
         * What the system alarms are set for, soonest first. A reminder that was scheduled and never shown stays until it
         * is delivered. One that was created with a time already past is not announced.
         */
        fun schedule(state: OrganizerData, now: Long, systemCalendarAllowed: Boolean): List<PlannedReminder> {
            val unseen = unseen(state, now, systemCalendarAllowed).mapTo(mutableSetOf()) { it.key }
            return desired(state, now, systemCalendarAllowed).filter { plan ->
                val delivery = state.deliveries.find { it.key == plan.key && it.revision == plan.revision }
                if (delivery != null && delivery.status !in setOf("snoozed", "retry", "received", "ringing")) false else plan.fireAt >= now - LATE_MS || plan.key in unseen
            }.sortedBy { it.fireAt }.take(MAX_ARMED)
        }
    }
}
