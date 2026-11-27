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
 * How one settle wait went. [how] alone is not enough to judge the wait: a `CAP` ending means three very
 * different things depending on whether the page was loading ([sawBusy]), the tree could not be read
 * ([sawTruncated]), or something really kept changing for the whole budget. [samples] says how much the
 * sampling itself cost.
 */
data class DeviceSettleOutcome(
    val how: DeviceSettled,
    val ms: Long,
    val samples: Int = 0,
    val sawBusy: Boolean = false,
    val sawTruncated: Boolean = false,
)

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
    ): DeviceSettleOutcome {
        val start = clock()
        val deadline = start + rule.capMs
        var last: DeviceScreenSample? = null
        var previous: DeviceScreenSample? = null
        var lastAt = Long.MIN_VALUE
        var cost = 0L
        var samples = 0
        var sawBusy = false
        var sawTruncated = false
        fun done(how: DeviceSettled) = DeviceSettleOutcome(how, clock() - start, samples, sawBusy, sawTruncated)
        while (true) {
            val now = clock()
            val event = lastEvent()?.takeIf { it >= start }
            val decision = rule.decide(start, now, event, waitForChange)
            if (decision == DeviceSettled.CAP || decision == DeviceSettled.NO_CHANGE) return done(decision)
            if (sample == null || event == null || now - start < rule.sampleFromMs) {
                if (decision != null) return done(decision)
                pause(pauseFor(now, deadline))
                continue
            }
            // A sample is due every stableGapMs, and a QUIET end needs one taken after the latest event.
            val due = lastAt == Long.MIN_VALUE || now - lastAt >= rule.stableGapMs ||
                (decision == DeviceSettled.QUIET && lastAt < event)
            if (due && now + cost < deadline) {
                previous = last
                val before = clock()
                val taken = sample(deadline)
                last = taken
                samples++
                if (taken.busy) sawBusy = true
                if (taken.truncated) sawTruncated = true
                lastAt = clock()
                cost = lastAt - before
                continue
            }
            val s = last
            if (s != null && !s.busy && !s.truncated) {
                val tooEarly = baseline != null && s.hash == baseline && lastAt - start < rule.firstEventMs
                if (!tooEarly) {
                    if (decision == DeviceSettled.QUIET && lastAt >= event) return done(DeviceSettled.QUIET)
                    val p = previous
                    if (p != null && !p.truncated && p.hash == s.hash) return done(DeviceSettled.STABLE)
                    if (now - start >= rule.animatedCapMs && animatedSince(now - ANIMATED_RECENT_MS)) {
                        return done(DeviceSettled.ANIMATED)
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

/**
 * Whether a screen is still loading, judged one node at a time so the decision is testable without a device.
 *
 * Only a short label counts: "加载中" is a spinner's caption, while a chat message or an article that happens
 * to mention loading is content. A determinate progress bar does not count either - it carries a range and can
 * sit at 40 % for minutes (a download, a video's position), which is not the page being unready.
 *
 * Follows OpenPhoneUse's `screen/ScreenBusy.kt` (MIT, Copyright (c) 2026 joungminsung). Its Korean and English
 * words are kept and the Chinese ones are added here; Melo's users are Chinese-first and the original list has
 * none.
 */
object DeviceScreenBusy {
    /** Progress indicator class names, matched on the simple name's suffix. */
    private val BAR_SUFFIXES = listOf("ProgressBar", "ProgressIndicator")

    /** Short captions that say the page is not ready. Lower-cased comparison. */
    val LOADING_WORDS = listOf(
        "加载", "載入", "载入", "请稍候", "請稍候", "正在载入", "正在加载",
        "로딩", "불러오는 중", "loading", "please wait",
    )

    /** A loading caption is short; longer text is content that merely mentions it. */
    const val MAX_LABEL = 20

    /**
     * [hasRange] is whether the node reports a value range (`AccessibilityNodeInfo.getRangeInfo() != null`).
     * An indeterminate bar has none, and that is what "still working" looks like.
     */
    fun looksLoading(className: String?, text: String?, description: String?, hasRange: Boolean): Boolean {
        val simple = className?.substringAfterLast('.').orEmpty()
        if (BAR_SUFFIXES.any { simple.endsWith(it) }) return !hasRange
        return listOfNotNull(text, description).any { raw ->
            val t = raw.trim()
            t.isNotEmpty() && t.length <= MAX_LABEL && LOADING_WORDS.any { t.contains(it, ignoreCase = true) }
        }
    }
}

/**
 * A hash of what a screen shows, for deciding whether it changed between two reads. Deliberately not the text
 * the model is shown:
 *
 * - no coordinates, so a sheet or marker that slid a few pixels is the same screen;
 * - digits inside a *short* label count as 0, because a clock, a counter or "1.2 MB/s" ticks on its own;
 * - nothing inside a map, video or camera surface, whose content moves by itself forever.
 *
 * Equal hashes mean "the same screen to act on", not byte-equal output. Follows the `stabilityHash` of
 * OpenPhoneUse's `screen/TreeCompressor.kt` (MIT, Copyright (c) 2026 joungminsung).
 */
object DeviceScreenHash {
    const val SEED = 17

    /** Labels at most this long are treated as volatile, so their digits do not count. */
    const val VOLATILE_LABEL = 16

    private val DIGIT = Regex("[0-9]")
    private val SURFACE_SUFFIXES = listOf("SurfaceView", "TextureView", "VideoView", "PlayerView")

    /** A view that draws continuously: what is inside it is not part of the screen's identity. */
    fun isSurface(className: String?): Boolean {
        val c = className ?: return false
        val simple = c.substringAfterLast('.')
        return SURFACE_SUFFIXES.any { simple.endsWith(it) } || simple.contains("MapView") || c.contains(".maps.")
    }

    /** A short label with its digits zeroed; longer text is kept as it is. */
    fun stableLabel(raw: String): String {
        val t = raw.replace(Regex("\\s+"), " ").trim()
        return if (t.length <= VOLATILE_LABEL) DIGIT.replace(t, "0") else t
    }

    /** Packs the flags that change what an element *is*, not where it sits. */
    fun flags(
        clickable: Boolean = false, editable: Boolean = false, scrollable: Boolean = false,
        checked: Boolean = false, enabled: Boolean = true, focused: Boolean = false,
        selected: Boolean = false, moreBefore: Boolean = false, moreAfter: Boolean = false,
    ): Int {
        var f = 0
        if (clickable) f = f or 1
        if (editable) f = f or 2
        if (scrollable) f = f or 4
        if (checked) f = f or 8
        if (!enabled) f = f or 16
        if (focused) f = f or 32
        if (selected) f = f or 64
        if (moreBefore) f = f or 128
        if (moreAfter) f = f or 256
        return f
    }

    /** One node's contribution. Nodes with neither a label nor an action do not change the screen's identity. */
    fun mix(seed: Int, className: String?, label: String?, flags: Int, actionable: Boolean): Int {
        if (label.isNullOrBlank() && !actionable) return seed
        var h = seed
        h = 31 * h + (className?.substringAfterLast('.')?.hashCode() ?: 0)
        h = 31 * h + (label?.let { stableLabel(it) }?.hashCode() ?: 0)
        h = 31 * h + flags
        return h
    }

    /** The screen-level start: the app and whether the keyboard is up. */
    fun start(packageName: String?, keyboardVisible: Boolean): Int {
        var h = SEED
        h = 31 * h + (packageName?.hashCode() ?: 0)
        h = 31 * h + if (keyboardVisible) 1 else 0
        return h
    }
}

/**
 * Tells a page that is animating from a page that is loading.
 *
 * A map camera, a player's clock or a rotating banner fires content-change events forever, so waiting for
 * silence would burn the whole cap on every step of those apps. A source that has fired without a gap longer
 * than [gapMs] for at least [streakMs] is judged to be animating, and its events stop counting as "something
 * is still happening".
 *
 * Follows the streak logic of OpenPhoneUse's `service/IdleWaiter.kt` (MIT, Copyright (c) 2026 joungminsung).
 * Thresholds are its values; they were tuned on a physical device and are not verified on Melo's targets.
 */
class DeviceAnimationWatch(
    private val gapMs: Long = STREAK_GAP_MS,
    private val streakMs: Long = ANIMATION_STREAK_MS,
    private val maxSources: Int = MAX_SOURCES,
) {
    private class Streak(val start: Long, var last: Long)

    private val streaks = HashMap<Triple<Int, String?, Int>, Streak>()

    @Volatile
    private var lastAnimated = Long.MIN_VALUE

    /**
     * Records an event from one source and returns whether that source now looks like an animation. The caller
     * uses the answer to decide whether the event should count as activity.
     */
    fun onEvent(windowId: Int, className: String?, eventType: Int, now: Long): Boolean {
        val animating = synchronized(streaks) {
            val key = Triple(windowId, className, eventType)
            val s = streaks[key]
            if (s == null || now - s.last > gapMs) {
                if (streaks.size >= maxSources) streaks.entries.removeAll { now - it.value.last > gapMs }
                streaks[key] = Streak(now, now)
                false
            } else {
                s.last = now
                now - s.start >= streakMs
            }
        }
        if (animating) lastAnimated = now
        return animating
    }

    /** Whether an animating source fired at or after [since]. */
    fun animatingSince(since: Long): Boolean = lastAnimated.let { it != Long.MIN_VALUE && it >= since }

    /** Forgotten between runs: a new task must not inherit the last one's animation state. */
    fun reset() {
        synchronized(streaks) { streaks.clear() }
        lastAnimated = Long.MIN_VALUE
    }

    companion object {
        /** A source that fires with gaps of at most this long is one continuous stream. */
        const val STREAK_GAP_MS = 250L

        /** That stream counts as an animation once it has lasted this long. */
        const val ANIMATION_STREAK_MS = 800L

        const val MAX_SOURCES = 64
    }
}

