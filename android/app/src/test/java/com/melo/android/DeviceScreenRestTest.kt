package com.melo.android

import com.melo.android.device.DeviceAnimationWatch
import com.melo.android.device.DeviceScreenBusy
import com.melo.android.device.DeviceScreenHash
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The three judgements a settle wait needs besides the clock: is the page loading, did the screen change, and
 * is it merely animating. Each is a pure function or a pure state machine, so all of it runs without a device.
 */
class DeviceScreenRestTest {

    // ---- busy: a loading page must never be read early

    @Test
    fun anIndeterminateProgressBarMeansLoading() {
        assertTrue(DeviceScreenBusy.looksLoading("android.widget.ProgressBar", null, null, hasRange = false))
        assertTrue(DeviceScreenBusy.looksLoading("androidx.compose.LinearProgressIndicator", null, null, false))
    }

    @Test
    fun aProgressBarWithARangeIsAControlNotAWait() {
        // A download at 40 %, a video's position, a storage meter: it can sit there for minutes and the page
        // is perfectly ready to act on.
        assertFalse(DeviceScreenBusy.looksLoading("android.widget.ProgressBar", null, null, hasRange = true))
        assertFalse(DeviceScreenBusy.looksLoading("android.widget.SeekBar", null, null, hasRange = true))
    }

    @Test
    fun shortChineseLoadingCaptionsCount() {
        for (t in listOf("加载中", "加载中...", "正在加载", "载入中", "載入中", "请稍候", "請稍候")) {
            assertTrue(t, DeviceScreenBusy.looksLoading("android.widget.TextView", t, null, false))
        }
    }

    @Test
    fun koreanAndEnglishCaptionsStillCount() {
        for (t in listOf("로딩 중…", "불러오는 중", "Loading...", "Please wait")) {
            assertTrue(t, DeviceScreenBusy.looksLoading("android.widget.TextView", t, null, false))
        }
    }

    @Test
    fun longTextThatMerelyMentionsLoadingIsContent() {
        // A chat message or an article. Reading these as "the page is busy" would wait out the cap on every step.
        val sentence = "这篇文章讲的是页面加载速度的优化方法，作者给了很多例子"
        assertFalse(DeviceScreenBusy.looksLoading("android.widget.TextView", sentence, null, false))
        assertTrue("just over the limit is still content", sentence.length > DeviceScreenBusy.MAX_LABEL)
        assertFalse(DeviceScreenBusy.looksLoading("android.widget.TextView", "Loading screens explained", null, false))
    }

    @Test
    fun anOrdinaryScreenIsNotBusy() {
        assertFalse(DeviceScreenBusy.looksLoading("android.widget.Button", "发送", null, false))
        assertFalse(DeviceScreenBusy.looksLoading(null, null, null, false))
        assertFalse(DeviceScreenBusy.looksLoading("android.widget.TextView", "  ", "  ", false))
    }

    // ---- hash: what counts as "the same screen to act on"

    @Test
    fun aTickingClockDoesNotChangeTheScreen() {
        val a = DeviceScreenHash.mix(DeviceScreenHash.SEED, "TextView", "0:12", 0, actionable = false)
        val b = DeviceScreenHash.mix(DeviceScreenHash.SEED, "TextView", "0:47", 0, actionable = false)
        assertEquals(a, b)
    }

    @Test
    fun aSpeedOrPercentageDoesNotEither() {
        val a = DeviceScreenHash.mix(DeviceScreenHash.SEED, "TextView", "1.2 MB/s", 0, actionable = false)
        val b = DeviceScreenHash.mix(DeviceScreenHash.SEED, "TextView", "8.9 MB/s", 0, actionable = false)
        assertEquals(a, b)
    }

    @Test
    fun digitsInLongTextStillCount() {
        // A price list or a message: these are content, and a different number is a different screen.
        val long1 = "订单编号 20261128001 已经提交，等待卖家确认"
        val long2 = "订单编号 20261128002 已经提交，等待卖家确认"
        assertTrue(long1.length > DeviceScreenHash.VOLATILE_LABEL)
        assertNotEquals(
            DeviceScreenHash.mix(DeviceScreenHash.SEED, "TextView", long1, 0, actionable = false),
            DeviceScreenHash.mix(DeviceScreenHash.SEED, "TextView", long2, 0, actionable = false),
        )
    }

    @Test
    fun differentLabelsAreDifferentScreens() {
        assertNotEquals(
            DeviceScreenHash.mix(DeviceScreenHash.SEED, "Button", "发送", 0, actionable = true),
            DeviceScreenHash.mix(DeviceScreenHash.SEED, "Button", "取消", 0, actionable = true),
        )
    }

    @Test
    fun aNodeWithNoLabelAndNoActionIsInvisibleToTheHash() {
        val seed = 12345
        assertEquals(seed, DeviceScreenHash.mix(seed, "FrameLayout", "", 0, actionable = false))
        assertEquals(seed, DeviceScreenHash.mix(seed, "FrameLayout", null, 0, actionable = false))
    }

    @Test
    fun anUnlabelledButActionableNodeStillCounts() {
        val seed = 12345
        assertNotEquals(seed, DeviceScreenHash.mix(seed, "ImageButton", "", DeviceScreenHash.flags(clickable = true), actionable = true))
    }

    @Test
    fun aCheckboxFlippingIsAChange() {
        val off = DeviceScreenHash.mix(DeviceScreenHash.SEED, "CheckBox", "夜间模式", DeviceScreenHash.flags(clickable = true, checked = false), true)
        val on = DeviceScreenHash.mix(DeviceScreenHash.SEED, "CheckBox", "夜间模式", DeviceScreenHash.flags(clickable = true, checked = true), true)
        assertNotEquals(off, on)
    }

    @Test
    fun theKeyboardComingUpIsAChange() {
        assertNotEquals(
            DeviceScreenHash.start("com.app", keyboardVisible = false),
            DeviceScreenHash.start("com.app", keyboardVisible = true),
        )
    }

    @Test
    fun aDifferentAppIsADifferentScreen() {
        assertNotEquals(DeviceScreenHash.start("com.a", false), DeviceScreenHash.start("com.b", false))
    }

    @Test
    fun surfacesAreRecognised() {
        for (c in listOf(
            "android.view.SurfaceView", "android.view.TextureView", "android.widget.VideoView",
            "androidx.media3.ui.PlayerView", "com.google.android.gms.maps.MapView",
            "com.google.android.libraries.maps.internal.x",
        )) assertTrue(c, DeviceScreenHash.isSurface(c))
        for (c in listOf("android.widget.TextView", "android.widget.Button", null)) {
            assertFalse(String(charArrayOf()) + c, DeviceScreenHash.isSurface(c))
        }
    }

    // ---- animation: a page that moves for ever must not hold the wait open

    @Test
    fun oneEventIsNotAnAnimation() {
        val w = DeviceAnimationWatch()
        assertFalse(w.onEvent(1, "MapView", 0x800, 0))
    }

    @Test
    fun aContinuousStreamBecomesAnAnimation() {
        val w = DeviceAnimationWatch()
        var now = 0L
        var animating = false
        // A map camera firing every 100 ms: under the 250 ms gap, so the streak keeps growing.
        repeat(12) {
            animating = w.onEvent(1, "MapView", 0x800, now)
            now += 100
        }
        assertTrue("a stream longer than ANIMATION_STREAK_MS is an animation", animating)
        assertTrue(w.animatingSince(now - 300))
    }

    @Test
    fun aGapBreaksTheStreak() {
        val w = DeviceAnimationWatch()
        var now = 0L
        repeat(12) { w.onEvent(1, "MapView", 0x800, now); now += 100 }
        // A pause longer than the gap: this is a new page's events, not the old animation.
        now += DeviceAnimationWatch.STREAK_GAP_MS + 50
        assertFalse(w.onEvent(1, "MapView", 0x800, now))
    }

    @Test
    fun differentSourcesDoNotAddUp() {
        val w = DeviceAnimationWatch()
        var now = 0L
        // Twelve events, but each from a different view: a page drawing itself, not one thing animating.
        repeat(12) {
            assertFalse(w.onEvent(1, "View$it", 0x800, now))
            now += 100
        }
    }

    @Test
    fun aLoadingPageIsNotMistakenForAnimation() {
        val w = DeviceAnimationWatch()
        var now = 0L
        var animating = false
        // Rows arriving every 400 ms while a list loads: over the gap, so no streak ever forms.
        repeat(8) {
            animating = w.onEvent(1, "RecyclerView", 0x800, now)
            now += 400
        }
        assertFalse(animating)
    }

    @Test
    fun resetForgetsEverything() {
        val w = DeviceAnimationWatch()
        var now = 0L
        repeat(12) { w.onEvent(1, "MapView", 0x800, now); now += 100 }
        assertTrue(w.animatingSince(now - 300))
        w.reset()
        assertFalse(w.animatingSince(now - 300))
        assertFalse(w.onEvent(1, "MapView", 0x800, now))
    }

    @Test
    fun theSourceTableDoesNotGrowWithoutBound() {
        val w = DeviceAnimationWatch(maxSources = 4)
        var now = 0L
        // Far more distinct sources than the cap, spaced so the old ones expire and get swept.
        repeat(200) {
            w.onEvent(it, "View$it", 0x800, now)
            now += DeviceAnimationWatch.STREAK_GAP_MS + 10
        }
        // Nothing to assert beyond "it did not blow up or wrongly report an animation".
        assertFalse(w.animatingSince(now - 300))
    }
}
