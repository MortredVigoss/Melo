package com.melo.android.device.background

/** Fixed self-check API stages; there is no task text, app page or command in this error path. */
internal class BackgroundApiFailure(val stage: String, cause: Exception) : Exception(cause) {
    val original: Throwable get() = (cause as? java.lang.reflect.InvocationTargetException)?.targetException ?: cause!!
    fun detail(): String = original.message.orEmpty().replace(Regex("[\\p{Cc}\\p{Cf}]+"), " ")
        .replace(Regex("\\s+"), " ").trim().take(240)
    companion object {
        fun <T> at(stage: String, body: () -> T): T = try { body() } catch (error: Exception) { throw BackgroundApiFailure(stage, error) }
        fun <T> withCleanup(stage: String, cleanup: () -> Unit, body: () -> T): T {
            var primary: Throwable? = null
            try { return body() }
            catch (error: Throwable) { primary = error; throw error }
            finally {
                try { at(stage, cleanup) }
                catch (error: Throwable) {
                    if (primary == null) throw error
                    if (primary !== error) primary.addSuppressed(error)
                }
            }
        }
    }
}
