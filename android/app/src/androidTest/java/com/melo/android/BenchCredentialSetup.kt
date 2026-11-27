package com.melo.android

import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.Connection
import kotlinx.coroutines.runBlocking
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * Not a test: the only way to put a model credential into the emulator's vault from outside.
 *
 * `data/Storage.kt`'s CredentialVault encrypts with an Android Keystore key, so adb cannot write it and the
 * value must never appear in source, in a gradle argument, in output or in a fixture. The one clean channel
 * left is a file the app reads itself:
 *
 *   adb push <key file> /sdcard/Android/data/com.melo.android/files/melo-bench.key
 *   ./gradlew :app:connectedDebugAndroidTest \
 *     -Pandroid.testInstrumentationRunnerArguments.class=com.melo.android.BenchCredentialSetup,benchCredential=true
 *   adb shell rm <that path>
 *   adb emu avd snapshot save bench       # the credential goes into the snapshot
 *
 * The app's *external* files dir is the right place: `/data/local/tmp` belongs to the shell user and an app
 * process cannot read it, which is how the first attempt silently skipped and left the benchmark without a
 * credential. Opt-in is explicit (`benchCredential=true`) so that a missing file fails loudly here instead of
 * being discovered three steps later, while a run without the flag — CI included — skips.
 */
class BenchCredentialSetup {

    @Test
    fun storeTheBenchmarkCredential() = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Pass benchCredential=true to store a credential", args.getString("benchCredential") == "true")

        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        val pushed = File(app.getExternalFilesDir(null), FILE_NAME)
        check(pushed.exists()) { "Push the key to ${pushed.absolutePath} first" }

        // The exported file is "<key name>:<key>". Only the part after the last colon is the key itself
        // (a Bedrock API key starts with ABSK); sending the whole line gets
        // "Invalid API Key format: Must start with pre-defined prefix".
        val key = pushed.readText().trim().substringAfterLast(':').trim()
        check(key.length >= 20) { "The pushed file does not hold a usable key" }

        app.repository.initialize()
        // The connection has to be created here too, not just the credential. Repository.connectionKey
        // returns "" when settings.connections holds no entry with this id, so saveConnection(conn, null) —
        // what MobileTaskBenchmarkTest calls — can only ever *update* a connection that already exists.
        // On the emulator this project used before, someone had configured it by hand in the app once.
        app.repository.saveConnection(
            Connection(
                id = CREDENTIAL_ID, name = "Bedrock $DEFAULT_MODEL us-west-2",
                endpoint = ENDPOINT, model = DEFAULT_MODEL, protocol = "anthropic",
                stream = false, contextTokens = 400000,
            ),
            key,
        )
        check(app.repository.credential(CREDENTIAL_ID).length >= 20) { "The credential did not persist" }
        check(app.repository.data.value.settings.connections.any { it.id == CREDENTIAL_ID }) {
            "The connection did not persist"
        }
    }

    companion object {
        const val FILE_NAME = "melo-bench.key"

        /** Historical id, kept because changing it would orphan credentials already stored under it. */
        const val CREDENTIAL_ID = "bedrock-opus-smoke"

        const val ENDPOINT = "https://bedrock-runtime.us-west-2.amazonaws.com/anthropic/v1/messages"

        /** Sonnet by default: a benchmark pass is tens of model calls and Opus is not worth that here. */
        const val DEFAULT_MODEL = "us.anthropic.claude-sonnet-5-5"
    }
}
