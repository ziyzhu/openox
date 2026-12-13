package ai.openox.ox.runtime.profile

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.storage.AppStoragePaths

object ProfileStore {
    fun profiles(paths: AppStoragePaths): List<Profile> {
        val byID = linkedMapOf<String, Profile>()
        managedProfiles(paths).forEach { profile ->
            val existing = byID[profile.id]
            if (existing == null) byID[profile.id] = profile
            else if (existing.root.canonicalPath != profile.root.canonicalPath) {
                OxLog.warning("ProfileStore.duplicate", "id" to profile.id, "firstFolder" to existing.root.name, "secondFolder" to profile.root.name)
            }
        }
        OxLog.debug("ProfileStore.discover", "local" to byID.size)
        return byID.values.sortedBy { it.name.lowercase() }
    }

    private fun managedProfiles(paths: AppStoragePaths): List<Profile> =
        paths.profiles.listFiles().orEmpty().filter { it.isDirectory && !it.name.startsWith(".") }.mapNotNull(ProfileIO::profile)
}
