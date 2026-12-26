package com.melo.android

import com.melo.android.chat.*
import com.melo.android.data.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AskScopeTest {
    private val chat = Conversation(id = "thread", agentId = "helper", projectId = "first")
    private val target = Connection(id = "connection", model = "model")
    private fun scope(c: Conversation = chat, dest: Connection = target, history: Boolean = true,
                      calendar: Boolean = true, calendars: List<String> = listOf("a","b"), shell: Boolean = false) =
        questionScope(c, dest, mapOf("memory" to history), calendar, calendars, shell, false)

    @Test fun previousWorkBelongsOnlyToTheSameAudienceAndGrants() {
        val original = scope()
        assertEquals(original, scope(chat.copy(title = "changed"), calendars = listOf("b","a")))
        assertFalse(original.contains(target.endpoint))
        for (other in listOf(scope(chat.copy(projectId = null)), scope(chat.copy(agentId = "other")),
            scope(chat.copy(id = "different")), scope(chat.copy(phoneUseEnabled = false)),
            scope(dest = target.copy(endpoint = "https://other.invalid/")), scope(dest = target.copy(model = "other")),
            scope(dest = target.copy(id = "other")), scope(history = false), scope(calendar = false),
            scope(calendars = listOf("a")), scope(shell = true))) assertNotEquals(original, other)
    }

    @Test fun previousQuestionsAlreadyAnsweredOnAnotherDeviceAreNotPending() {
        val asked = Message(id = "q", role = "assistant", content = "When?", choices = buildJsonObject { put("kind","question") })
        val answer = Message(role = "user", content = "Now")
        assertEquals("q", questionBeforeAnswer(listOf(asked, answer)))
        assertNull(questionBeforeAnswer(listOf(asked, answer, asked.copy(id = "next", choices = null), answer)))
        assertNull(questionBeforeAnswer(listOf(asked, answer, answer)))
        assertNull(questionBeforeAnswer(listOf(asked)))
        assertNull(questionBeforeAnswer(emptyList()))
    }
}
