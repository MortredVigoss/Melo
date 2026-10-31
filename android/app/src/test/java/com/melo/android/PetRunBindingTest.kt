package com.melo.android

import com.melo.android.data.*
import com.melo.android.pet.PetRunBinding
import com.melo.android.pet.PetSettings
import org.junit.Assert.*
import org.junit.Test

class PetRunBindingTest {
    @Test fun aFastCompletedRunIsFoundWithoutAnyTransientRuntimeEntry() {
        val old = RunRecord(id = "old", chatId = "pet", prompt = "first", status = "completed")
        val other = RunRecord(id = "other", chatId = "manual", prompt = "unrelated", status = "completed")
        val current = RunRecord(id = "new", chatId = "pet", prompt = "open settings", status = "completed")
        assertNull(PetRunBinding.created(AppData(runs = listOf(old, other)), "pet", setOf("old")))
        assertEquals(current, PetRunBinding.created(AppData(runs = listOf(old, other, current)), "pet", setOf("old")))
    }
    @Test fun aCustomIconHasItsOwnBoundedSizeWithoutChangingTheAnimationSize() {
        val settings = PetSettings.normalize(PetSettings(sizeDp = 220, imageSizeDp = 999, customImage = "local.png"))
        assertEquals(220, settings.sizeDp)
        assertEquals(160, settings.imageSizeDp)
        assertEquals(48, PetSettings.normalize(settings.copy(imageSizeDp = -2)).imageSizeDp)
    }
}
