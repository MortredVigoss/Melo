package com.melo.android.pet

/** A user dictation outlives the recognizer's short provider sessions. */
class PetDictation {
    private val committed = mutableListOf<String>()
    private var sequence = 0L
    var active: Long? = null; private set
    var finishing = false; private set
    private var partial = ""
    val text get() = (committed + partial).filter(String::isNotBlank).joinToString(" ").trim()
    fun begin(): Long? {
        if (finishing) return null
        check(active == null)
        return (++sequence).also { active = it; partial = "" }
    }
    fun accepts(id: Long) = active == id
    fun partial(id: Long, value: String): Boolean { if (!accepts(id)) return false; partial = value.trim(); return true }
    fun segment(id: Long, value: String): Boolean {
        if (!accepts(id)) return false
        value.trim().takeIf(String::isNotBlank)?.let(committed::add); partial = ""; return true
    }
    fun end(id: Long, value: String): Boolean {
        if (!accepts(id)) return false
        segment(id, value.ifBlank { partial }); active = null; return true
    }
    fun finish() { finishing = true }
    fun resume() { check(active == null); finishing = false }
}
