package ai.openox.ox.runtime.storage

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.profile.ProfileIO

object StorageMigrator {
    fun migrateApp(paths: AppStoragePaths) {
        attempt("pendingRename") {
            paths.pendingRenames.listFiles().orEmpty().forEach { request ->
                val profile = ProfileIO.profiles(paths).firstOrNull { it.id == request.name }
                if (profile != null) ProfileIO.rename(paths, profile, request.readText().trim())
                request.delete()
            }
        }
    }

    private fun attempt(step: String, body: () -> Unit) {
        try {
            body()
        } catch (error: Exception) {
            OxLog.error("storage.migrate.failed", "step" to step, "message" to error.message)
        }
    }
}
