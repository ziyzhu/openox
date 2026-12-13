package ai.openox.ox.runtime.skills

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.files.ZipArchiveCodec
import ai.openox.ox.runtime.files.ZipArchiveError
import ai.openox.ox.runtime.files.readPackage
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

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

    internal const val INVALID = "This package doesn't contain a valid SKILL.md."
}

/** Opens, reviews and saves .skill packages into the Profile, as iOS SkillImportCoordinator. */
internal class SkillImportCoordinator(private val host: () -> LocalHost, private val scope: CoroutineScope) {
    enum class Resolution { Add, Replace, Copy }

    sealed interface State {
        data object Idle : State
        class Loading(val job: Job) : State
        data class Reviewing(val proposal: SkillImportProposal) : State
        data class Saving(val proposal: SkillImportProposal) : State
        data class Imported(val skill: Skill) : State
    }

    var state by mutableStateOf<State>(State.Idle)
        private set
    var errorMessage by mutableStateOf<String?>(null)
        private set
    val proposal: SkillImportProposal? get() = when (val current = state) {
        is State.Reviewing -> current.proposal
        is State.Saving -> current.proposal
        else -> null
    }
    val isSaving: Boolean get() = state is State.Saving
    val importedSkill: Skill? get() = (state as? State.Imported)?.skill

    fun receive(uri: Uri, sourceName: String) {
        if (isSaving) {
            errorMessage = "Wait for the current skill import to finish."
            OxLog.info("SkillImport.rejected", "reason" to "saving", "source" to sourceName)
            return
        }
        (state as? State.Loading)?.job?.cancel()
        val request = UUID.randomUUID().toString()
        errorMessage = null
        state = State.Loading(scope.launch {
            try {
                val proposal = withContext(Dispatchers.IO) {
                    if (sourceName.substringAfterLast('.').lowercase() != "skill") throw SkillError(SkillPackageCodec.INVALID)
                    val data = host().application.readPackage(uri, SkillPackageCodec.MAXIMUM_PACKAGE_BYTES) { SkillError(it.message(SkillPackageCodec.INVALID, "This skill package is too large.")) }
                    SkillPackageCodec.decode(data, sourceName)
                }
                state = State.Reviewing(proposal)
                OxLog.info("SkillImport.ready", "request" to request, "name" to proposal.skill.name, "source" to sourceName)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                state = State.Idle
                errorMessage = error.message
                OxLog.error("SkillImport.open", error, "request" to request, "source" to sourceName)
            }
        })
    }

    fun install(resolution: Resolution) {
        val proposal = (state as? State.Reviewing)?.proposal ?: return
        state = State.Saving(proposal)
        scope.launch {
            try {
                var skill = proposal.skill
                var replacing: String? = null
                when (resolution) {
                    Resolution.Add -> Unit
                    Resolution.Replace -> replacing = skill.name
                    Resolution.Copy -> {
                        val base = skill.name
                        var suffix = 2
                        while (host().skills.exists(skill.name)) skill = skill.copy(name = "$base-${suffix++}")
                    }
                }
                val saved = host().saveSkill(skill, replacing, proposal.resources)
                state = State.Imported(saved)
                OxLog.info("SkillImport.saved", "name" to saved.name, "resolution" to resolution.name.lowercase())
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                state = State.Reviewing(proposal)
                errorMessage = error.message
                OxLog.error("SkillImport.save", error, "name" to proposal.skill.name)
            }
        }
    }

    fun dismissProposal() { if (state is State.Reviewing) state = State.Idle }
    fun dismissError() { errorMessage = null }
    fun consumeImportedSkill() { if (state is State.Imported) state = State.Idle }
}
