package com.melo.android

import androidx.test.core.app.ApplicationProvider
import com.melo.android.data.Connection
import kotlinx.coroutines.runBlocking
import org.junit.rules.ExternalResource

/** Direct client tests supply their own HTTP credentials but use the same saved-connection budget lookup as chat. */
class FixtureConnections : ExternalResource() {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private val ids = mutableSetOf<String>()

    suspend fun register(connection: Connection): Connection {
        app.repository.initialize()
        app.repository.change { data ->
            check(data.settings.connections.none { it.id == connection.id })
            data.copy(settings = data.settings.copy(connections = data.settings.connections + connection))
        }
        ids.add(connection.id)
        return connection
    }

    override fun after() {
        if (ids.isEmpty()) return
        runBlocking {
            app.repository.change { data ->
                data.copy(settings = data.settings.copy(connections = data.settings.connections.filterNot { it.id in ids }))
            }
        }
    }
}
