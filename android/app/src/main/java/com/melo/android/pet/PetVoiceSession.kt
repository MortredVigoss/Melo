package com.melo.android.pet

import java.util.UUID

/** One recognition result may become one user turn; stale callbacks have no effect. */
class PetVoiceSession(private val identity: () -> String = { UUID.randomUUID().toString() }) {
    private var active: String? = null
    fun begin(): String = identity().also { active = it }
    fun accepts(id: String) = active == id
    fun finish(id: String): Boolean = if (accepts(id)) { active = null; true } else false
    fun cancel(id: String) = finish(id)
    fun clear() { active = null }
}
