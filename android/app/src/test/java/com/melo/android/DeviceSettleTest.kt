package com.melo.android

import com.melo.android.device.DeviceScreenSample
import com.melo.android.device.DeviceSettle
import com.melo.android.device.DeviceSettleRule
import com.melo.android.device.DeviceSettled
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Settling after an action. The flat 650 ms wait it replaces was both too long for a screen that is already
 * done and too short for one still fetching content, so these tests pin both directions: a quick screen must
 * return early, and a loading or not-yet-changed screen must not be read.
 */
class DeviceSettleTest {

    private class Fake(var now: Long = 0L) {
        val reads = ArrayList<Long>()
        fun clock(): Long = now
        suspend fun pause(ms: Long) { now += ms }
    }

    private val rule = DeviceSettleRule()

    // ---- decide(): the pure decision table

    @Test
    fun capAlwaysEndsTheWait() {
        assertEquals(DeviceSettled.CAP, rule.decide(0, rule.capMs, null, true))
        // Even with an event that just arrived.
        assertEquals(DeviceSettled.CAP, rule.decide(0, rule.capMs, rule.capMs, true))
    }

    @Test
    fun afterAnActionAWaitWithoutEventsLastsFirstEventMs() {
        assertEquals(null, rule.decide(0, rule.firstEventMs - 1, null, waitForChange = true))
        assertEquals(DeviceSettled.NO_CHANGE, rule.decide(0, rule.firstEventMs, null, waitForChange = true))
    }

    @Test
    fun aPlainReadDoesNotWaitForAChangeThatIsNotComing() {
        // Nothing was done to the screen, so there is nothing to wait for beyond one quiet gap.
        assertEquals(null, rule.decide(0, rule.quietMs - 1, null, waitForChange = false))
        assertEquals(DeviceSettled.QUIET, rule.decide(0, rule.quietMs, null, waitForChange = false))
    }

    @Test
    fun anEventRestartsTheQuietGap() {
        assertEquals(null, rule.decide(0, 300, 100, waitForChange = true))
        assertEquals(DeviceSettled.QUIET, rule.decide(0, 100 + rule.quietMs, 100, waitForChange = true))
    }

    @Test
    fun anEventThatArrivesLateRunsIntoTheCapInstead() {
        // With capMs 650 and quietMs 250, an event after 400 ms leaves no room for a full quiet gap, so the
        // wait ends on the cap. That is the intended consequence of holding the worst case at the old 650 ms:
        // a screen that is still changing late is read at 650 ms either way, exactly as before this change.
        assertEquals(DeviceSettled.CAP, rule.decide(0, rule.capMs, 500, waitForChange = true))
    }

    // ---- settle(): the loop

    @Test
    fun anActionWithNoVisibleEffectGivesUpAtFirstEventMs() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(rule, f::clock, { null }, waitForChange = true, pause = f::pause)
        assertEquals(DeviceSettled.NO_CHANGE, out.how)
        // The wait rechecks every POLL_MS, so it ends within one poll of the deadline, never before it.
        assertTrue("ended at ${f.now} ms", f.now >= rule.firstEventMs)
        assertTrue("ended at ${f.now} ms", f.now < rule.firstEventMs + DeviceSettle.POLL_MS)
    }

    @Test
    fun aScreenThatSettlesEarlyCostsFarLessThanTheOldFlatWait() = runTest {
        val f = Fake()
        // One event at 40 ms, then silence; samples differ from the baseline and are not busy.
        val out = DeviceSettle.settle(
            rule, f::clock, { 40L }, waitForChange = true, baseline = 1,
            sample = { DeviceScreenSample(hash = 2) }, pause = f::pause,
        )
        assertTrue("ended on evidence, not on the cap", out.how == DeviceSettled.STABLE || out.how == DeviceSettled.QUIET)
        assertTrue("took ${f.now} ms, must beat the 650 ms flat wait", f.now < 650)
    }

    @Test
    fun twoIdenticalSamplesAreStable() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(
            rule, f::clock, { 10L }, waitForChange = true, baseline = 1,
            sample = { DeviceScreenSample(hash = 7) }, pause = f::pause,
        )
        assertEquals(DeviceSettled.STABLE, out.how)
    }

    @Test
    fun aLoadingScreenIsNeverReadEarly() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(
            rule, f::clock, { 10L }, waitForChange = true, baseline = 1,
            sample = { DeviceScreenSample(hash = 7, busy = true) }, pause = f::pause,
        )
        assertEquals(DeviceSettled.CAP, out.how)
        assertTrue(f.now >= rule.capMs)
    }

    @Test
    fun aTruncatedReadProvesNothing() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(
            rule, f::clock, { 10L }, waitForChange = true, baseline = 1,
            sample = { DeviceScreenSample(hash = 7, truncated = true) }, pause = f::pause,
        )
        assertEquals(DeviceSettled.CAP, out.how)
    }

    @Test
    fun anUnchangedScreenThisSoonMeansTheChangeHasNotShownYet() = runTest {
        val f = Fake()
        var calls = 0
        // The screen still looks exactly like the one the tap was aimed at. Before firstEventMs that is not
        // evidence of rest; after it, the same sample may end the wait.
        val out = DeviceSettle.settle(
            rule, f::clock, { 10L }, waitForChange = true, baseline = 7,
            sample = { calls++; DeviceScreenSample(hash = 7) }, pause = f::pause,
        )
        assertTrue("waited past firstEventMs", f.now >= rule.firstEventMs)
        assertTrue("kept sampling", calls > 1)
        assertTrue(out.how == DeviceSettled.STABLE || out.how == DeviceSettled.QUIET || out.how == DeviceSettled.CAP)
    }

    @Test
    fun anAnimatedPageEndsOnItsOwnCapInsteadOfTheFullOne() = runTest {
        val f = Fake()
        var n = 0
        val out = DeviceSettle.settle(
            rule, f::clock, { f.now - 10 }, waitForChange = true, baseline = 1,
            animatedSince = { true },
            // Never the same twice, so STABLE can never fire; a map camera looks like this.
            sample = { DeviceScreenSample(hash = n++) }, pause = f::pause,
        )
        assertEquals(DeviceSettled.ANIMATED, out.how)
        assertTrue("ended on the animated cap, not the full one", f.now in rule.animatedCapMs until rule.capMs)
    }

    @Test
    fun withoutASamplerItIsTheOldEventOnlyBehaviour() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(rule, f::clock, { 100L }, waitForChange = true, pause = f::pause)
        assertEquals(DeviceSettled.QUIET, out.how)
        assertTrue("ended at ${f.now} ms", f.now >= 100 + rule.quietMs)
        assertTrue("ended at ${f.now} ms", f.now < 100 + rule.quietMs + DeviceSettle.POLL_MS)
    }

    // ---- scaled()

    @Test
    fun aFasterSettingGivesUpSoonerButNeverShortensTheGaps() {
        val fast = rule.scaled(0.7)
        assertTrue(fast.capMs < rule.capMs)
        assertTrue(fast.firstEventMs < rule.firstEventMs)
        assertEquals(rule.quietMs, fast.quietMs)
        assertEquals(rule.stableGapMs, fast.stableGapMs)
    }

    @Test
    fun aSlowerSettingStretchesEverything() {
        val slow = rule.scaled(1.4)
        assertTrue(slow.capMs > rule.capMs)
        assertTrue(slow.quietMs > rule.quietMs)
        assertTrue(slow.stableGapMs > rule.stableGapMs)
    }

    @Test
    fun scalingByOneIsTheSameRule() {
        assertEquals(rule, rule.scaled(1.0))
    }

    @Test
    fun theWorstCaseNeverExceedsTheFlatWaitItReplaces() {
        // 650 ms was the unconditional wait after every action until 2026-11. A page that never goes quiet (a
        // map, a video, a list still streaming rows) reaches the cap every time, so a cap above 650 would make
        // those pages slower than before this change. Raising it is a deliberate trade (worst-case latency for
        // fewer model round trips on half-drawn screens) and needs the device benchmark behind it.
        assertEquals(650L, DeviceSettleRule().capMs)
        assertTrue(DeviceSettleRule().firstEventMs < DeviceSettleRule().capMs)
    }

    // ---- what the trace needs: a CAP ending means three different things

    @Test
    fun aCapOnALoadingPageIsReportedAsBusy() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(
            rule, f::clock, { 10L }, waitForChange = true,
            sample = { DeviceScreenSample(hash = 7, busy = true) }, pause = f::pause,
        )
        assertEquals(DeviceSettled.CAP, out.how)
        assertTrue("the trace must be able to tell this from an unreadable tree", out.sawBusy)
        assertFalse(out.sawTruncated)
        assertTrue(out.samples > 0)
    }

    @Test
    fun aCapOnAnUnreadableTreeIsReportedAsTruncated() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(
            rule, f::clock, { 10L }, waitForChange = true,
            sample = { DeviceScreenSample(hash = 7, truncated = true) }, pause = f::pause,
        )
        assertEquals(DeviceSettled.CAP, out.how)
        assertTrue("sampling never produced evidence", out.sawTruncated)
        assertFalse(out.sawBusy)
    }

    @Test
    fun anEndWithoutSamplingReportsNoSamples() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(rule, f::clock, { null }, waitForChange = true, pause = f::pause)
        assertEquals(DeviceSettled.NO_CHANGE, out.how)
        assertEquals(0, out.samples)
        assertFalse(out.sawBusy)
        assertFalse(out.sawTruncated)
    }

    @Test
    fun theOutcomeCarriesHowLongItWaited() = runTest {
        val f = Fake()
        val out = DeviceSettle.settle(rule, f::clock, { null }, waitForChange = true, pause = f::pause)
        assertEquals(f.now, out.ms)
        assertTrue(out.ms >= rule.firstEventMs)
    }
}
