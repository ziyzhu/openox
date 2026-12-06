package ai.openox.ox.runtime.skills

import ai.openox.ox.runtime.files.ZipArchiveCodec
import ai.openox.ox.runtime.files.ZipArchiveError

/** A decoded .skill package awaiting the user's choice, as iOS SkillImportProposal. */
data class SkillImportProposal(val skill: Skill, val resources: Map<String, String>, val sourceName: String)

/** Encodes and decodes .skill packages (a ZIP of <name>/SKILL.md plus resources), as iOS SkillPackageCodec. */
object SkillPackageCodec {
    const val MAXIMUM_PACKAGE_BYTES = 1_048_576
    const val MAXIMUM_SKILL_BYTES = 524_288
    private const val MAXIMUM_ENTRIES = 64

    fun encode(skill: Skill, resources: Map<String, String>): ByteArray {
        SkillResources.validate(skill, resources)
        val files = (resources + (SkillFiles.FILE_NAME to SkillFiles.serialize(skill))).toSortedMap()
        return zip { ZipArchiveCodec.encode(files.map { (path, text) -> ZipArchiveCodec.Entry("${skill.name}/$path", text.toByteArray()) }, MAXIMUM_PACKAGE_BYTES) }
    }

    fun decode(data: ByteArray, sourceName: String): SkillImportProposal {
        val files = zip { ZipArchiveCodec.decode(data, MAXIMUM_PACKAGE_BYTES, MAXIMUM_SKILL_BYTES, MAXIMUM_ENTRIES) }
        val main = files.firstOrNull { it.path.endsWith("/${SkillFiles.FILE_NAME}") } ?: throw SkillError(INVALID)
        val name = main.path.substringBefore('/')
        if (main.path != "$name/${SkillFiles.FILE_NAME}" || name in SkillFiles.reservedNames) throw SkillError(INVALID)
        val skill = SkillFiles.parse(main.data.toString(Charsets.UTF_8), name, SkillOwner.User) ?: throw SkillError(INVALID)
        val resources = mutableMapOf<String, String>()
        for (file in files) {
            if (file.path == main.path) continue
            if (!file.path.startsWith("$name/")) throw SkillError("This skill package contains an unsafe path.")
            val relative = file.path.removePrefix("$name/")
            if (!SkillResources.isResourcePath(relative) || relative in resources) throw SkillError(INVALID)
            resources[relative] = runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(file.data)).toString() }.getOrElse { throw SkillError(INVALID) }
        }
        SkillResources.validate(skill, resources)
        return SkillImportProposal(skill, resources, sourceName)
    }

    private fun <T> zip(body: () -> T): T = try {
        body()
    } catch (error: ZipArchiveError) {
        throw SkillError(when (error.kind) {
            ZipArchiveError.Kind.TooLarge -> "This skill package is too large."
            ZipArchiveError.Kind.InvalidArchive -> "This isn't a valid skill package."
            ZipArchiveError.Kind.Encrypted -> "Encrypted skill packages aren't supported."
            ZipArchiveError.Kind.UnsupportedCompression -> "This skill package uses unsupported compression."
            ZipArchiveError.Kind.UnsafePath -> "This skill package contains an unsafe path."
            ZipArchiveError.Kind.ChecksumMismatch -> "This skill package appears to be damaged."
        })
    }

    private const val INVALID = "This package doesn't contain a valid SKILL.md."
}
