package com.melo.android

import com.melo.android.chat.ChatTurn
import com.melo.android.chat.ChatRuntime
import com.melo.android.data.RunRecord
import com.melo.android.ui.WarRoomPresentation
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WarRoomPresentationTest {
    private fun scene(operations: Int = 0, pipeline: List<String> = emptyList(), waiting: Boolean = false) = buildJsonObject {
        put("operations", JsonArray(List(operations) { buildJsonObject { put("id", "op$it"); put("status", if (waiting && it == operations - 1) "waiting" else "running") } }))
        put("pipeline", JsonArray(pipeline.map { buildJsonObject { put("id", it) } }))
    }
    private fun run(id: String, status: String = "running", operations: Int = 0, pipeline: List<String> = emptyList(), waiting: Boolean = false) =
        RunRecord(id = id, chatId = "c", prompt = "q", status = status, sharedScene = scene(operations, pipeline, waiting))

    @Test fun userPromptIsVisibleOnlyWhileAnActionWaits() {
        assertTrue(WarRoomPresentation.needsUser(run("held", operations = 1, waiting = true)))
        assertFalse(WarRoomPresentation.needsUser(run("released", operations = 1)))
        for (status in listOf("completed", "partial", "blocked", "unverified", "cancelled")) {
            assertFalse(WarRoomPresentation.needsUser(run("ended", status = status, operations = 1, waiting = true)))
        }
    }

    @Test fun revisedDraftDoesNotBlankTheDisplayOrChangeTheRecoveryText() {
        val first = ChatTurn().withDraft("First answer")
        val waiting = first.withDraft("")
        org.junit.Assert.assertEquals("First answer", waiting.visibleDraft)
        org.junit.Assert.assertEquals("", waiting.partial)
        org.junit.Assert.assertEquals("First answer", waiting.withDraft("  ").visibleDraft)
        val turn = waiting.withDraft("New")
        org.junit.Assert.assertEquals("New", turn.partial)
        org.junit.Assert.assertEquals("New", turn.visibleDraft)
        org.junit.Assert.assertEquals("OK", turn.withDraft("OK").visibleDraft)
    }

    @Test fun draftSnapshotsBelongToOneRunAndOnlyChangesNeedCheckpoints() {
        val start = ChatRuntime(turns = mapOf("c" to ChatTurn("new")))
        org.junit.Assert.assertNull(start.changedPartial("c", "new", ""))
        val streaming = start.updateTurn("c", "new") { it.withDraft("latest") }
        org.junit.Assert.assertEquals("latest", streaming.changedPartial("c", "new", ""))
        org.junit.Assert.assertSame(streaming, streaming.updateTurn("c", "new") { it.withDraft("latest") })
        org.junit.Assert.assertSame(streaming, streaming.updateTurn("c", "old") { error("stale callback ran") })
        org.junit.Assert.assertNull(streaming.changedPartial("c", "old", ""))
        org.junit.Assert.assertNull(streaming.changedPartial("c", "new", "latest"))
        val checking = streaming.updateTurn("c", "new") { it.withDraft("") }
        org.junit.Assert.assertEquals("", checking.changedPartial("c", "new", "latest"))
        org.junit.Assert.assertEquals("latest", checking.turns.getValue("c").visibleDraft)
    }

    @Test fun aReasonCodeAlreadyExplainedByTheSummaryIsNotRepeatedAsAnError() {
        for (code in listOf("GOAL_UNAVAILABLE", "LIMIT_DELIVERED", "GOAL_CHECK_UNAVAILABLE", "ROUND_LIMIT", "MISSING_TOOL_EVIDENCE")) {
            org.junit.Assert.assertNull(code, com.melo.android.ui.visibleRunError(code, summarized = true))
            org.junit.Assert.assertEquals("without a summary the code is the only explanation", code, com.melo.android.ui.visibleRunError(code, summarized = false))
        }
        for (message in listOf("模型服务或上游网关暂时不可用（HTTP 504）。", "请求已取消，提问和部分文字已保留。", "Request failed"))
            org.junit.Assert.assertEquals(message, com.melo.android.ui.visibleRunError(message, summarized = true))
        org.junit.Assert.assertNull(com.melo.android.ui.visibleRunError("  ", summarized = false)); org.junit.Assert.assertNull(com.melo.android.ui.visibleRunError(null, summarized = true))
        org.junit.Assert.assertEquals("未核验", com.melo.android.ui.executionStatus("unverified")); org.junit.Assert.assertEquals("等待补充", com.melo.android.ui.executionStatus("needs_user"))
    }


    @Test fun provisionalToolPreambleRestoresOnlyTheImmediatelyPrecedingCandidate() {
        val empty = ChatTurn().withPreview("checking").withPreview("")
        assertTrue(empty.visibleDraft.isEmpty() && empty.partial.isEmpty())
        val previous = ChatTurn().withDraft("A longer candidate").withDraft("")
        val revision = previous.withPreview("New").withPreview("New draft")
        org.junit.Assert.assertEquals("New draft", revision.visibleDraft)
        val restored = revision.withPreview("").withDraft("")
        org.junit.Assert.assertEquals("A longer candidate", restored.visibleDraft)
        assertTrue(restored.partial.isEmpty())
        val accepted = restored.withPreview("OK").withDraft("OK").withDraft("")
        org.junit.Assert.assertEquals("OK", accepted.withPreview("Tool").withPreview("").visibleDraft)
    }
}
