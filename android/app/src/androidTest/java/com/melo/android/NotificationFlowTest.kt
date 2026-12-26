package com.melo.android

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.rule.GrantPermissionRule
import com.melo.android.device.PhoneResult
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/** What a conversation announced is taken back once it is on the screen, and only that. */
class NotificationFlowTest {
    @get:Rule val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)
    @get:Rule val compose = createEmptyComposeRule()
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private val manager get() = app.getSystemService(NotificationManager::class.java)
    private val chats = mutableListOf<String>()
    private fun posted(chatId: String) = manager.activeNotifications.any { it.tag == "phone-result:$chatId" }

    @After fun restore() = runBlocking<Unit> { chats.forEach { app.repository.deleteChat(it); PhoneResult.seen(app, it) } }

    @Test fun openingAConversationTakesItsNoticeBackAndRotationKeepsThePersonsPlace() {
        runBlocking { app.engine.initialize().join(); repeat(2) { chats += app.repository.newChat() } }
        val (opened, other) = chats
        chats.forEach { PhoneResult.show(app, it, "completed", "Fixture reply", overApp = false) }
        waitUntil(10_000) { posted(opened) && posted(other) }
        ActivityScenario.launch<MainActivity>(Intent(app, MainActivity::class.java).putExtra("melo_chat_id", opened)).use { scenario ->
            // The notification is dismissed by the conversation's composition.
            // Advance frames while waiting for the app and Android to agree.
            compose.waitUntil(20_000) { app.chatOnScreen == opened && !posted(opened) }
            assertEquals(opened, app.chatOnScreen); assertTrue(posted(other))
            compose.onAllNodesWithText("总览").onFirst().performClick()
            compose.waitUntil(10_000) { app.chatOnScreen == null }
            // The intent the screen was opened with still names the conversation.
            scenario.recreate()
            compose.waitUntil(20_000) { compose.onAllNodesWithText("开始新对话").fetchSemanticsNodes().isNotEmpty() }
            assertNull(app.chatOnScreen); assertTrue(posted(other))
        }
    }
}
