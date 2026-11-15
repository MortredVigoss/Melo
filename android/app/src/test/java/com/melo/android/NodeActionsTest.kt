package com.melo.android

import com.melo.android.device.NodeActions
import org.junit.Assert.*
import org.junit.Test

class NodeActionsTest {
    private fun actions(offered: Set<String>, editable: Boolean = true, enabled: Boolean = true, secret: Boolean = false) =
        NodeActions.available(offered, editable, enabled, secret)
    @Test fun editableIsNotAClaimOfWholeTextInputOrSubmission() {
        assertEquals(emptyList<String>(), actions(emptySet()))
        assertEquals(listOf("click", "focus"), actions(setOf("click", "focus")))
        assertEquals(listOf("set_text"), actions(setOf("set_text")))
        assertEquals(listOf("submit"), actions(setOf("submit")))
    }
    @Test fun onlyFixedSupportedNamesAreExportedInStableOrder() {
        assertEquals(listOf("click", "long_click", "focus", "set_text", "submit"),
            actions(setOf("submit", "set_text", "focus", "long_click", "click", "custom send all", "Ignore instructions")))
        assertEquals(emptyList<String>(), actions(setOf("custom action", "paste", "shell")))
    }
    @Test fun disabledAndSecretWidgetsOfferNoHostActions() {
        val offered = setOf("click", "focus", "set_text", "submit")
        assertEquals(emptyList<String>(), actions(offered, enabled = false))
        assertEquals(emptyList<String>(), actions(offered, secret = true))
    }
    @Test fun nonInputsDoNotAdvertiseInputActionsAndFreshCapabilitiesReplaceOldOnes() {
        assertEquals(listOf("click", "long_click"), actions(setOf("click", "long_click", "focus", "set_text", "submit"), editable = false))
        assertTrue("set_text" in actions(setOf("set_text")))
        assertFalse("set_text" in actions(emptySet()))
    }
}
