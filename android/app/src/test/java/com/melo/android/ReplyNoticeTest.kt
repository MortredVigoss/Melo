package com.melo.android

import com.melo.android.device.PhoneResult
import org.junit.Assert.*
import org.junit.Test

// 2026-12-25. Only a reply to phone work was announced; every other reply that ended in the background said nothing.
class ReplyNoticeTest {
    private fun due(inDialog: Boolean = false, phoneWork: Boolean = false, meloVisible: Boolean = false, onScreen: Boolean = false, petAnswers: Boolean = false) =
        PhoneResult.due(inDialog, phoneWork, meloVisible, onScreen, petAnswers)

    @Test fun aReplyThatEndsWhereThePersonIsNotLookingIsAnnounced() {
        for (phoneWork in listOf(false, true)) {
            assertTrue("Melo is in the background", due(phoneWork = phoneWork))
            assertTrue("it failed in the background", due(inDialog = true, phoneWork = phoneWork))
            assertTrue("another conversation is open", due(phoneWork = phoneWork, meloVisible = true))
        }
    }
    @Test fun nothingIsAnnouncedToSomeoneWhoSeesIt() {
        for (phoneWork in listOf(false, true)) {
            assertFalse("this conversation is open", due(phoneWork = phoneWork, meloVisible = true, onScreen = true))
            assertFalse("Melo shows the failure in a dialog", due(inDialog = true, phoneWork = phoneWork, meloVisible = true))
        }
        assertFalse("the desktop pet says it", due(petAnswers = true))
        assertTrue("the result of phone work is kept as before", due(phoneWork = true, petAnswers = true))
    }
    @Test fun theNoticePreservesDeliveryAndVerificationStatus() {
        assertEquals("Melo · 部分完成", PhoneResult.title("partial"))
        assertEquals("Melo · 结果未核实", PhoneResult.title("unverified"))
        assertEquals("Melo · 未完成", PhoneResult.title("blocked"))
        assertEquals("Melo · 本次额度已用完", PhoneResult.title("budget_exhausted"))
        assertEquals("Melo · 需要你", PhoneResult.title("needs_user"))
        assertEquals("Melo · 完成", PhoneResult.title("completed"))
    }
    @Test fun notificationsOfOneConversationDoNotShareATagWithAnother() {
        assertEquals(3, setOf(PhoneResult.notifyTag(null), PhoneResult.notifyTag("a"), PhoneResult.notifyTag("b")).size)
        assertNotEquals(PhoneResult.title("completed"), PhoneResult.title("failed"))
    }
}
