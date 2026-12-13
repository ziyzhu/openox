package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog

fun Services.reloadProfileConfiguration() {
    preferences = preferencesFile?.let { runCatching { ServicePreferences.load(it) }.getOrNull() } ?: ServicePreferences()
    OxLog.info("ServiceManager.profileConfiguration.reloaded", "names" to preferences.names.size)
}
