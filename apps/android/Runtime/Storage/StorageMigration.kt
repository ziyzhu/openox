package ai.openox.ox.runtime.storage

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.AppStateStore
import ai.openox.ox.platform.models.ConnectionSettings
import ai.openox.ox.runtime.profile.ProfileIO
import android.content.SharedPreferences
import androidx.core.content.edit

object StorageMigrator {
    fun migrateApp(paths: AppStoragePaths, preferences: SharedPreferences) {
        attempt("legacyPreferences") {
            val profileID = preferences.getString("profileId", null)
            if (profileID != null) {
                val state = AppStateStore.get(paths)
                if (state.value.activeProfileID == null) state.update { it.copy(activeProfileID = profileID) }
                if (preferences.getBoolean("allowConnections", false)) {
                    val file = ConnectionSettings.file(paths.profileConfiguration(profileID))
                    if (!file.exists()) ConnectionSettings(allowConnections = true).save(file)
                }
                preferences.edit { remove("profileId").remove("allowConnections") }
                OxLog.info("storage.migrate.preferences", "profile" to profileID)
            }
        }
        attempt("pendingRename") {
            paths.pendingRenames.listFiles().orEmpty().forEach { request ->
                val profile = ai.openox.ox.runtime.profile.ProfileStore.profiles(paths).firstOrNull { it.id == request.name }
                if (profile != null) ProfileIO.rename(paths, profile, request.readText().trim())
                request.delete()
            }
        }
    }

    private fun attempt(step: String, body: () -> Unit) {
        try {
            body()
        } catch (error: Exception) {
            OxLog.error("storage.migrate.failed", error, "step" to step)
        }
    }
}
