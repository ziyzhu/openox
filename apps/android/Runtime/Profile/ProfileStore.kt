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

    fun createProfile(paths: AppStoragePaths, name: String, parent: java.io.File? = null): Profile {
        val clean = ProfileIO.cleanName(name)
        require(name.isNotBlank() && !clean.startsWith(".") && clean.length <= 100 && '\\' !in clean)
        if (profiles(paths).any { it.name.equals(clean, true) }) throw IllegalArgumentException("A Profile named “$clean” already exists. Choose a different name.")
        val profile = if (parent == null) ProfileIO.create(paths, java.util.UUID.randomUUID().toString().uppercase(), clean) else {
            val root = java.io.File(parent, clean)
            if (root.exists() || !root.mkdir()) throw IllegalStateException("Could not create the Profile")
            val config = ProfileConfig(java.util.UUID.randomUUID().toString().uppercase(), java.time.Instant.now().toString(), ProfileIO.CURRENT_VERSION)
            ProfileIO.writeConfig(config, root)
            val marker = java.io.File(paths.profiles, clean)
            ProfileIO.writeConfig(config.copy(contentDirectory = root.absolutePath), marker)
            ProfileIO.profile(marker) ?: throw IllegalStateException("Could not create the Profile")
        }
        OxLog.info("StorageRoot.createProfile", "profile" to profile.id, "location" to profile.location.label)
        return profile
    }

    private fun managedProfiles(paths: AppStoragePaths): List<Profile> =
        paths.profiles.listFiles().orEmpty().filter { it.isDirectory && !it.name.startsWith(".") }.mapNotNull(ProfileIO::profile)
}
