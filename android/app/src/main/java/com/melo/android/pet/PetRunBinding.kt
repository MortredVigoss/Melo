package com.melo.android.pet

import com.melo.android.data.AppData
import com.melo.android.data.RunRecord

/** A completed fast turn is still discoverable after its transient runtime row disappears. */
object PetRunBinding {
    fun created(data: AppData, chatId: String, previous: Set<String>): RunRecord? =
        data.runs.firstOrNull { it.chatId == chatId && it.id !in previous }
}
