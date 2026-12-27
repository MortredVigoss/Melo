package com.melo.android

import com.melo.android.organizer.*
import org.junit.Assert.*
import org.junit.Test

// 2026-12-25. Without the exact alarm permission Android may run an alarm an hour late, and after the phone was
// off it runs days late. A reminder more than two minutes late used to be recorded as missed and never shown.
class ReminderScheduleTest {
    private val minute = 60_000L
    private val hour = 60 * minute
    private val at = java.time.Instant.parse("2026-10-26T00:00:00Z").toEpochMilli()
    private val todo = TodoItem("task", "Fixture", remindAt = at, revision = 3)
    private val event = CalendarEvent("event", "Fixture", startAt = at, endAt = at + 30 * minute, timeZone = "UTC", remindAt = at, revision = 3)
    private val feed = CalendarSource("feed", "ics", "Fixture", reminders = true, reminderMinutes = 0)
    private val row = CalendarOccurrence("row", "row-event", feed.id, "Fixture", at, at + 30 * minute)
    /** One of each kind that can remind. */
    private val kinds = listOf(
        OrganizerData(core = OrganizerCore(todos = listOf(todo))),
        OrganizerData(core = OrganizerCore(events = listOf(event))),
        OrganizerData(sources = listOf(feed), external = listOf(row)),
    )

    private fun schedule(state: OrganizerData, now: Long) = ReminderEngine.schedule(state, now, true)
    /** What the app stores each time it sets the system alarms. */
    private fun reconciled(state: OrganizerData, now: Long) = state.copy(planned = schedule(state, now))
    private fun delivered(state: OrganizerData, status: String, now: Long, snoozeUntil: Long? = null): OrganizerData {
        val plan = state.planned.single()
        return state.copy(deliveries = listOf(ReminderDelivery(plan.key, plan.revision, plan.fireAt, status, now, snoozeUntil)))
    }

    @Test fun aReminderWhoseAlarmRunsLateStaysScheduledAtItsOwnTimeUntilItIsDelivered() {
        for (kind in kinds) {
            var state = reconciled(kind, at - hour)
            for (late in listOf(3 * minute, hour, 72 * hour)) {
                state = reconciled(state, at + late)
                assertEquals("${late / minute} minutes late", at, state.planned.single().fireAt)
            }
            // Claimed, then shown: it is not delivered a second time.
            val claimed = delivered(state, "received", at + 72 * hour)
            assertEquals(at, schedule(claimed, at + 72 * hour).single().fireAt)
            for (status in listOf("posted", "acknowledged", "timed_out", "missed", "notifications_blocked"))
                assertTrue(status, schedule(delivered(state, status, at + 72 * hour), at + 72 * hour).isEmpty())
        }
    }
    @Test fun processDeathBeforeNotificationPostRetriesOnlyThatOccurrence() {
        for (kind in kinds) {
            val claimed = delivered(reconciled(kind, at - hour), "received", at)
            val plan = claimed.planned.single()
            val receipt = ReminderEngine.Posted(plan.key, plan.revision, plan.fireAt)
            for (shown in listOf(emptySet(), setOf(receipt.copy(revision = plan.revision + 1)), setOf(receipt.copy(fireAt = at - hour)))) {
                val recovered = ReminderEngine.recoverClaims(claimed, shown)
                assertEquals("retry", recovered.deliveries.single().status)
                for (time in listOf(at + 2000, at + 72 * hour)) assertEquals(plan.fireAt, schedule(recovered, time).single().fireAt)
                assertTrue(schedule(recovered.copy(core = OrganizerCore(), external = emptyList()), at + 2000).isEmpty())
            }
            val alreadyShown = ReminderEngine.recoverClaims(claimed, setOf(receipt))
            assertEquals("posted", alreadyShown.deliveries.single().status)
            assertTrue(schedule(alreadyShown, at + 2000).isEmpty())
            assertEquals(alreadyShown, ReminderEngine.recoverClaims(alreadyShown, emptySet()))
            val ringing = delivered(claimed, "ringing", at)
            assertTrue(schedule(ReminderEngine.recoverClaims(ringing, emptySet()), at + 2000).isEmpty())
        }
    }

    @Test fun aLateNoticeStaysUntilThePersonDealsWithItAndGoesWithItsOwner() {
        for (kind in kinds) {
            val now = at + 5 * hour
            val state = delivered(reconciled(reconciled(kind, at - hour), now), "posted", now)
            assertFalse(ReminderEngine.outdated(state, state.deliveries.single(), now + hour, true))
            assertTrue(ReminderEngine.outdated(state.copy(core = OrganizerCore(), external = emptyList()), state.deliveries.single(), now, true))
        }
        // An event that was announced in time takes its notice back once it is over.
        val onTime = delivered(reconciled(kinds[1], at - hour), "posted", at)
        assertFalse(ReminderEngine.outdated(onTime, onTime.deliveries.single(), at + 20 * minute, true))
        assertTrue(ReminderEngine.outdated(onTime, onTime.deliveries.single(), at + hour, true))
    }
    @Test fun aSnoozedReminderIsDeliveredLateToo() {
        for (kind in kinds) {
            val until = at + 10 * minute
            val snoozed = delivered(reconciled(kind, at - hour), "snoozed", at, until)
            assertEquals(until, schedule(snoozed, at + minute).single().fireAt)
            assertEquals(until, schedule(reconciled(snoozed, at + minute), at + 9 * hour).single().fireAt)
        }
    }
    @Test fun completingOrMovingALateReminderDropsItAndRenamingItDoesNot() {
        val state = reconciled(kinds[0], at - hour)
        val now = at + hour
        fun with(changed: TodoItem) = schedule(state.copy(core = OrganizerCore(todos = listOf(changed))), now)
        assertTrue(with(todo.copy(completed = true, revision = 4)).isEmpty())
        assertTrue(with(todo.copy(remindAt = null, revision = 4)).isEmpty())
        assertEquals(now + hour, with(todo.copy(remindAt = now + hour, revision = 4)).single().fireAt)
        assertEquals(4 to at, with(todo.copy(title = "Renamed", revision = 4)).single().let { it.revision to it.fireAt })
    }
    @Test fun aReminderThatWasNeverScheduledForThePastIsNotAnnounced() {
        for (kind in kinds) assertTrue(schedule(kind, at + hour).isEmpty())
    }
    @Test fun anAlertThatIsOverDoesNotHoldAPlace() {
        val state = delivered(reconciled(kinds[0], at - hour), "ringing", at)
        assertEquals(1, schedule(state, at + minute).size)
        assertTrue(schedule(state, at + hour).isEmpty())
    }
    @Test fun aLateReminderSaysWhenItWasMeantFor() {
        val plan = schedule(reconciled(kinds[0], at - hour), at).single()
        for (strong in listOf(false, true)) {
            assertFalse(ReminderEngine.detail(plan, strong, at + minute).contains(formatOrganizerTime(at)))
            assertTrue(ReminderEngine.detail(plan, strong, at + hour).contains(formatOrganizerTime(at)))
        }
    }
}
