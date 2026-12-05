package ai.openox.ox.platform.models

import java.io.File
import java.net.URI
import kotlinx.serialization.Serializable

sealed interface HostEndpoint {
    val url: String

    data class Remote(override val url: String) : HostEndpoint {
        override fun toString(): String = url
    }

    data object Local : HostEndpoint {
        override val url = "ox-local://device"

        override fun toString(): String = url
    }

    companion object {
        const val DEFAULT_PORT = 9876

        fun parse(value: String): Result<HostEndpoint> = runCatching {
            val trimmed = value.trim()
            require(trimmed.isNotEmpty()) { "Enter a Host address" }
            if (trimmed == Local.url) return@runCatching Local
            val withScheme = if ("://" in trimmed) trimmed else "ws://$trimmed"
            val uri = URI(withScheme)
            require(uri.scheme == "ws" || uri.scheme == "wss") { "Ox Host endpoint must be a ws:// or wss:// URL" }
            require(!uri.host.isNullOrEmpty()) { "Ox Host endpoint needs a host name" }
            val port = if (uri.port == -1 && uri.scheme == "ws") DEFAULT_PORT else uri.port
            val normalized = URI(uri.scheme, null, uri.host, port, uri.path?.ifEmpty { "/" } ?: "/", null, null)
            Remote(normalized.toString())
        }
    }
}

@Serializable
data class ConnectionSettings(val format: Int = 1, val allowConnections: Boolean = false) {
    fun save(file: File) {
        if (format != 1) throw IllegalStateException("Stored Connection settings data is not compatible with this version of Ox.")
        file.writeAtomically(storageJson.encodeToString(serializer(), this))
    }

    companion object {
        fun file(configuration: File): File = File(configuration, "connections.json")

        fun load(file: File): ConnectionSettings {
            if (!file.exists()) return ConnectionSettings()
            return storageJson.decodeFromString(serializer(), file.readText()).also {
                if (it.format != 1) throw IllegalStateException("Stored Connection settings data is not compatible with this version of Ox.")
            }
        }
    }
}
