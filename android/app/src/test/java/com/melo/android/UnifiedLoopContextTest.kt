package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class UnifiedLoopContextTest {
    @Test fun onlyAnExplicitLiveChatMayProvideModelAndHistory() {
        val defaultConn = Connection(id = "c-default", name = "Default", endpoint = "https://example.com/v1", model = "default-model", protocol = "anthropic")
        val chatConn = Connection(id = "c-chat", name = "ChatConn", endpoint = "https://example.com/v1", model = "base-model", protocol = "anthropic")
        val agent = Agent(id = "a1", name = "Assistant", instructions = "Always reply in concise Chinese.", model = "agent-model", replyLanguage = "zh", maxTaskIterations = 40)
        val olderChat = Conversation(id = "old", agentId = "a1", updatedAt = "2026-12-01T00:00:00Z", messages = listOf(Message(role = "user", content = "Old message")))
        val activeChat = Conversation(
            id = "active",
            agentId = "a1",
            connectionId = "c-chat",
            model = "user-chosen-model",
            updatedAt = "2026-12-06T12:00:00Z",
            contextLedger = buildJsonObject { put("summary", "User is comparing coffee shops in Surry Hills.") },
            messages = listOf(
                Message(role = "user", content = "帮我查一下附近咖啡店"),
                Message(role = "assistant", content = "已找到三家评分较高的咖啡店。"),
            ),
        )
        val data = AppData(
            settings = Settings(activeConnection = "c-default", connections = listOf(defaultConn, chatConn)),
            agents = listOf(agent),
            chats = listOf(olderChat, activeChat),
        )

        val standalone = resolveStandaloneDeviceContext(data, { error("unbound entry must not load chat instructions") })
        assertNull(standalone.chat)
        assertEquals(defaultConn.id, standalone.connection?.id)
        assertEquals("", standalone.recentConversationSummary)
        val voiceCtx = resolveStandaloneDeviceContext(data, { chat -> data.agents.first { it.id == chat.agentId }.instructions }, chatId = activeChat.id)
        assertEquals("active", voiceCtx.chat?.id)
        assertEquals("c-chat", voiceCtx.connection?.id)
        assertEquals("user-chosen-model", voiceCtx.connection?.model)
        assertEquals("Always reply in concise Chinese.", voiceCtx.instructions)
        assertTrue(voiceCtx.recentConversationSummary.contains("Surry Hills"))
        assertTrue(voiceCtx.recentConversationSummary.contains("帮我查一下附近咖啡店"))
        assertEquals("zh", voiceCtx.agentConfig.text("replyLanguage"))

        fun resolve(snapshot: AppData) = resolveStandaloneDeviceContext(snapshot, { "scoped" }, activeChat.id)
        val binding = ChatDeviceContext(activeChat, voiceCtx.connection!!, "fixture", "instructions", "run")
        assertTrue(binding.current(data) { "instructions" })
        assertFalse(binding.current(data) { "updated" })
        assertFalse(binding.current(data.copy(chats = listOf(activeChat.copy(agentId = "other")))) { "instructions" })
        assertFalse(binding.current(data.copy(chats = listOf(activeChat.copy(phoneUseEnabled = false)))) { "instructions" })
        assertFalse(binding.current(data.copy(settings = data.settings.copy(connections = listOf(chatConn.copy(endpoint = "https://fixture.invalid"))))) { "instructions" })
        val disabled = data.copy(agents = listOf(agent.copy(contextSources = mapOf("memory" to false))))
        assertEquals("", resolve(disabled).recentConversationSummary)
        val portable = activeChat.copy(connectionId = null, portableModel = buildJsonObject { put("id", "unmapped") })
        val unbound = resolve(data.copy(chats = listOf(portable)))
        assertNull(unbound.connection)
        assertEquals("", unbound.recentConversationSummary)
        assertNull(resolve(data.copy(chats = emptyList())).connection)
        assertNull(resolve(data.copy(chats = listOf(activeChat.copy(phoneUseEnabled = false)))).connection)
        val scoped = workflowScope(activeChat, chatConn, 0, "initial")
        assertNotEquals(scoped, workflowScope(activeChat.copy(id = "other"), chatConn, 0, "initial"))
        assertNotEquals(scoped, workflowScope(activeChat, chatConn.copy(endpoint = "https://fixture.invalid"), 0, "initial"))
        assertNotEquals(scoped, workflowScope(activeChat, chatConn, 0, "revised"))
        assertNotEquals(scoped, workflowScope(activeChat, chatConn, 1, "initial"))
    }

    @Test fun standaloneFallsBackToDefaultAgentAndGlobalConnectionWhenNoChatsExist() {
        val defaultConn = Connection(id = "c-default", name = "Default", endpoint = "https://example.com/v1", model = "global-model", protocol = "anthropic")
        val agent = Agent(id = "a1", name = "Default", instructions = "Default agent persona.", model = "")
        val data = AppData(
            settings = Settings(activeConnection = "c-default", connections = listOf(defaultConn)),
            agents = listOf(agent),
            chats = emptyList(),
        )
        val ctx = resolveStandaloneDeviceContext(data, { "" }, chatId = null)
        assertNull(ctx.chat)
        assertEquals("c-default", ctx.connection?.id)
        assertEquals("global-model", ctx.connection?.model)
        assertEquals("Default agent persona.", ctx.instructions)
        assertEquals("", ctx.recentConversationSummary)
    }
}
