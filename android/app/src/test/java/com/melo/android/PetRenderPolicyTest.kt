package com.melo.android

import com.melo.android.pet.*
import org.junit.Assert.*
import org.junit.Test

class PetRenderPolicyTest {
    @Test fun defaultsKeepExistingAnimationsAndCustomImageAlwaysWins() {
        val defaults = PetSettings()
        assertFalse(defaults.staticDisplay)
        assertEquals("animated:${defaults.skin}", PetRenderPolicy.key(defaults))
        assertEquals("static:${defaults.skin}", PetRenderPolicy.key(defaults.copy(staticDisplay = true)))
        assertEquals("image:held", PetRenderPolicy.key(defaults.copy(customImage = "held", staticDisplay = true)))
    }
    @Test fun changingDisplayDoesNotChangeVoiceConversationOrAnimationPreferences() {
        val held = PetSettings(skin = "fish", customImage = "held", autoActions = true, chatId = "chat", speechLanguage = "zh-CN", speakReplies = false, anchorX = 23, anchorY = 42)
        val changed = PetSettings.normalize(held.copy(staticDisplay = true))
        assertEquals(held, changed.copy(staticDisplay = false))
    }
    @Test fun staticBodyKeepsTheSkinSizeWhileCustomImagesKeepTheirOwnSize() {
        assertEquals(90f, PetRenderPolicy.imageWidth(PetSettings(sizeDp = 240, staticDisplay = true), 180, 480), 0.01f)
        assertEquals(80f, PetRenderPolicy.imageWidth(PetSettings(customImage = "held", staticDisplay = true), 180, 480), 0.01f)
    }
}
