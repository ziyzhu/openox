package ai.openox.ox.platform.models

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.storage.AppStoragePaths

class ConnectionAccess(private val paths: AppStoragePaths, private val profileID: String) {
    private var settings = load(profileID)
    var onChange: (() -> Unit)? = null

    var allowsConnections: Boolean
        get() = settings.allowConnections
        set(value) {
            setAllowsConnections(value, profileID)
        }

    fun allowsConnections(profileID: String): Boolean = if (profileID == this.profileID) settings.allowConnections else load(profileID).allowConnections

    fun setAllowsConnections(value: Boolean, profileID: String): Boolean {
        val active = profileID == this.profileID
        val file = ConnectionSettings.file(paths.profileConfiguration(profileID))
        try {
            val next = ConnectionSettings.load(file)
            if (active && next != settings) throw IllegalStateException("Connection settings changed externally")
            if (next.allowConnections == value) return true
            next.copy(allowConnections = value).save(file)
        } catch (error: Exception) {
            OxLog.error("connectionAccess.save.failed", "profile" to profileID, "message" to error.message)
            return false
        }
        OxLog.info("connectionAccess", "allowConnections" to value, "profile" to profileID, "active" to active)
        if (active) {
            settings = load(profileID)
            onChange?.invoke()
        }
        return true
    }

    private fun load(profileID: String): ConnectionSettings = try {
        ConnectionSettings.load(ConnectionSettings.file(paths.profileConfiguration(profileID)))
    } catch (error: Exception) {
        OxLog.error("connectionAccess.load.failed", "profile" to profileID, "message" to error.message)
        ConnectionSettings()
    }
}
