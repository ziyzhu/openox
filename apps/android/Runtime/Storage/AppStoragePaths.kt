package ai.openox.ox.runtime.storage

import android.content.Context
import java.io.File

class AppStoragePaths(context: Context) {
    val applicationSupport: File = context.filesDir
    val caches: File = context.cacheDir
    val discoveredModels = File(caches, "DiscoveredModels.json")
    val providerModelCatalog = File(caches, "ProviderModelCatalog.json")
    val documents = File(applicationSupport, "Documents")
    val profiles = File(documents, "Profiles")
    val configuration = File(applicationSupport, "Configuration")
    val settings = File(configuration, "settings.json")
    val deviceFolderGrants = File(configuration, "device-folder-grants.json")
    val state = File(applicationSupport, "state.json")
    val logs = File(applicationSupport, "logs.jsonl")
    val trash = File(applicationSupport, ".Trash")
    val pendingRenames = File(configuration, "pending-renames")

    fun profileConfiguration(profileId: String) = File(configuration, "profiles/$profileId")

    companion object {
        const val PROFILE_STATE = ".ox"
        const val LOCAL_REPOSITORY = "repositories/Local"
    }
}
