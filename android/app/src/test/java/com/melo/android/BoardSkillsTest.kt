package com.melo.android

import com.melo.android.data.*
import com.melo.android.network.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

/** The Board skill adapter's checkable-before-HTTP half; the Core-shaped half is covered by shared/agent/boardSkills.test.js. */
class BoardSkillsTest {
    private fun board(endpoint: String) = buildJsonObject { put("endpoint", endpoint) }

    @Test fun credentialIsBoundToTheNormalizedBoardAddress() {
        val a = BoardSkillsAdapter.credentialId("https://board.example.com", false)
        assertTrue(a.startsWith("board:"))
        assertEquals(a, BoardSkillsAdapter.credentialId("https://board.example.com/", false))
        assertNotEquals(a, BoardSkillsAdapter.credentialId("https://other.example.com", false))
        assertNotEquals(a, SharedSearchAdapter.credentialId("https://board.example.com", false))
    }

    @Test fun missingSettingsOrTokenStopBeforeAnyRequest() {
        assertNull(BoardSkillsAdapter.guard(board("https://board.example.com"), "token", false))
        assertEquals("BOARD_UNAVAILABLE", BoardSkillsAdapter.guard(null, "token", false)!!.data.text("code"))
        assertEquals("BOARD_UNAVAILABLE", BoardSkillsAdapter.guard(board(""), "token", false)!!.data.text("code"))
        assertEquals("BOARD_CREDENTIAL_UNAVAILABLE", BoardSkillsAdapter.guard(board("https://board.example.com"), "", false)!!.data.text("code"))
        assertEquals("BOARD_CREDENTIAL_INVALID", BoardSkillsAdapter.guard(board("https://board.example.com"), "bad token", false)!!.data.text("code"))
        assertEquals("BOARD_CREDENTIAL_INVALID", BoardSkillsAdapter.guard(board("https://board.example.com"), "x".repeat(4097), false)!!.data.text("code"))
    }

    @Test fun cleartextBoardAddressIsRejectedOutsideDebugFixtures() {
        assertEquals("BOARD_UNAVAILABLE", BoardSkillsAdapter.guard(board("http://board.example.com"), "token", false)!!.data.text("code"))
        assertEquals("BOARD_UNAVAILABLE", BoardSkillsAdapter.guard(board("http://192.168.1.1"), "token", true)!!.data.text("code"))
        assertNull(BoardSkillsAdapter.guard(board("http://127.0.0.1:1234"), "token", true))
        assertEquals("BOARD_UNAVAILABLE", BoardSkillsAdapter.guard(board("https://user:pass@board.example.com"), "token", false)!!.data.text("code"))
    }
}
