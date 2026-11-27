package com.melo.android.device

/*
 * Settling follows OpenPhoneUse's `service/IdleWaiter.kt` and `SettlePolicy`
 * (MIT, Copyright (c) 2026 joungminsung, https://github.com/joungminsung/OpenPhoneUse),
 * reimplemented here against Melo's observation model. Its design contributions kept below:
 * the five end conditions, and the rule that an unchanged screen *this soon* means the change
 * has not shown yet rather than that the action did nothing.
 */

/**
 * How a settle wait ended, recorded with the step timings so a slow step can be explained.
 *
 * - [NO_CHANGE]: nothing happened at all within [DeviceSettleRule.firstEventMs]; the action had no visible effect.
 * - [QUIET]: no UI event for [DeviceSettleRule.quietMs] since the latest one.
 * - [STABLE]: two screen samples [DeviceSettleRule.stableGapMs] apart were identical.
 * - [ANIMATED]: the page keeps moving (a map, a player) but nothing is loading, so the shorter
 *   [DeviceSettleRule.animatedCapMs] ended the wait instead of burning the whole cap on every step.
 * - [CAP]: [DeviceSettleRule.capMs] passed.
 */
enum class DeviceSettled { NO_CHANGE, QUIET, STABLE, ANIMATED, CAP }

/**
 * One screen sample taken while settling: [hash] identifies what the screen shows (not its pixels, so a
 * marker that moved a few px is the same screen), [busy] is a visible loading indicator, and [truncated]
 * means the read hit its deadline and therefore proves nothing.
 */
data class DeviceScreenSample(val hash: Int, val busy: Boolean = false, val truncated: Boolean = false)

/**
 * When the UI counts as settled after an action.
 *
 * Until 2026-11 every action waited a flat 650 ms and the screen was read whatever state it was in. That is
 * both too long (most taps settle in well under 300 ms) and too short (a page still fetching its content was
 * read half-drawn, and the model then spent another 5-7 s round trip on a screen it had already left). The
 * wait now ends at the first condition that holds, so a quick screen costs little and a loading one is
 * waited out.
 *
 * Defaults are chosen so this change cannot be slower than what it replaces. [capMs] equals the old flat
 * wait, so the worst case is unchanged; a screen that reaches rest earlier returns earlier, which is the whole
 * gain. A page that never goes quiet (a map, a video, a list still streaming rows) therefore still costs 650 ms
 * and no more, exactly as before. Raising [capMs] to read slow pages more accurately is a separate decision
 * that needs the device benchmark to justify it, because it trades worst-case latency for fewer wasted model
 * round trips on a half-drawn screen.
 */
data class DeviceSettleRule(
    val firstEventMs: Long = 600,
    val quietMs: Long = 250,
    val capMs: Long = 650,
    val stableGapMs: Long = 120,
    val animatedCapMs: Long = 450,
    /** Samples start only this long into the wait: a splash screen holds still too, and must not read as stable. */
    val sampleFromMs: Long = 0,
) {
    /**
     * The decision at [now] for a wait that began at [start] (one clock, ms); null = keep waiting.
     * [lastEvent] is the latest UI event at or after [start], or null when none came.
     *
     * With [waitForChange] (after an action) a wait without events lasts [firstEventMs], because the change
     * may still be on its way. Without it (a plain screen read) there is nothing to wait for, so the start
     * itself counts as the event.
     */
    fun decide(start: Long, now: Long, lastEvent: Long?, waitForChange: Boolean): DeviceSettled? {
        val elapsed = now - start
        if (elapsed >= capMs) return DeviceSettled.CAP
        if (lastEvent == null) {
            return if (waitForChange) {
                if (elapsed >= firstEventMs) DeviceSettled.NO_CHANGE else null
            } else {
                if (elapsed >= quietMs) DeviceSettled.QUIET else null
            }
        }
        return if (now - lastEvent >= quietMs) DeviceSettled.QUIET else null
    }

    /** This rule with every duration scaled, for a user-facing "slower / faster" preference. */
    fun scaled(scale: Double): DeviceSettleRule {
        if (scale == 1.0) return this
        fun ms(v: Long, s: Double) = Math.round(v * s)
        // Faster only gives up sooner: the gaps that decide "the screen has settled" never shrink, so a fast
        // setting can never read a screen that is still moving.
        val gaps = maxOf(scale, 1.0)
        return DeviceSettleRule(
            ms(firstEventMs, scale), ms(quietMs, gaps), ms(capMs, scale), ms(stableGapMs, gaps),
            ms(animatedCapMs, scale), ms(sampleFromMs, scale),
        )
    }
}

object DeviceSettle {
    /**
     * Waits per [rule] and says how the wait ended.
     *
     * [clock] and [pause] are injected so this is testable without a device or real time. [lastEvent] returns
     * when the newest counted UI event arrived (ms on the same clock), or null when none has since the wait
     * began. [sample], when given, reads the screen about every [DeviceSettleRule.stableGapMs]; it is handed
     * the wait's deadline and must return by then, marking its result [DeviceScreenSample.truncated] if it
     * could not finish.
     *
     * A QUIET, STABLE or ANIMATED end needs the newest sample to agree:
     * - it must not be [DeviceScreenSample.busy] (a spinner, a "loading" label): then the wait runs to the cap;
     * - before [DeviceSettleRule.firstEventMs] it must differ from [baseline], the screen the action was aimed
     *   at: unchanged *this soon* more likely means the change has not shown yet than that nothing happened;
     * - it must not be [DeviceScreenSample.truncated], which proves nothing either way.
     *
     * [animatedSince] reports whether a continuously drawing source (a map camera, a player clock) fired that
     * recently; such a page never goes quiet, so [DeviceSettleRule.animatedCapMs] ends the wait instead.
     */
    suspend fun settle(
        rule: DeviceSettleRule,
        clock: () -> Long,
        lastEvent: () -> Long?,
        waitForChange: Boolean,
        baseline: Int? = null,
        animatedSince: (Long) -> Boolean = { false },
        sample: (suspend (deadline: Long) -> DeviceScreenSample)? = null,
        pause: suspend (Long) -> Unit = { },
    ): DeviceSettled {
        val start = clock()
        val deadline = start + rule.capMs
        var last: DeviceScreenSample? = null
        var previous: DeviceScreenSample? = null
        var lastAt = Long.MIN_VALUE
        var cost = 0L
        while (true) {
            val now = clock()
            val event = lastEvent()?.takeIf { it >= start }
            val decision = rule.decide(start, now, event, waitForChange)
            if (decision == DeviceSettled.CAP || decision == DeviceSettled.NO_CHANGE) return decision
            if (sample == null || event == null || now - start < rule.sampleFromMs) {
                if (decision != null) return decision
                pause(pauseFor(now, deadline))
                continue
            }
            // A sample is due every stableGapMs, and a QUIET end needs one taken after the latest event.
            val due = lastAt == Long.MIN_VALUE || now - lastAt >= rule.stableGapMs ||
                (decision == DeviceSettled.QUIET && lastAt < event)
            if (due && now + cost < deadline) {
                previous = last
                val before = clock()
                last = sample(deadline)
                lastAt = clock()
                cost = lastAt - before
                continue
            }
            val s = last
            if (s != null && !s.busy && !s.truncated) {
                val tooEarly = baseline != null && s.hash == baseline && lastAt - start < rule.firstEventMs
                if (!tooEarly) {
                    if (decision == DeviceSettled.QUIET && lastAt >= event) return DeviceSettled.QUIET
                    val p = previous
                    if (p != null && !p.truncated && p.hash == s.hash) return DeviceSettled.STABLE
                    if (now - start >= rule.animatedCapMs && animatedSince(now - ANIMATED_RECENT_MS)) {
                        return DeviceSettled.ANIMATED
                    }
                }
            }
            pause(pauseFor(now, deadline))
        }
    }

    private fun pauseFor(now: Long, deadline: Long): Long = minOf(POLL_MS, deadline - now).coerceAtLeast(1)

    /** How often the wait rechecks when it is not taking a sample. */
    const val POLL_MS = 30L

    /** "Still animating" = a continuously drawing source fired this recently. */
    const val ANIMATED_RECENT_MS = 300L
}
