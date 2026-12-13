package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.files.ZipArchiveCodec
import ai.openox.ox.runtime.files.ZipArchiveError
import ai.openox.ox.runtime.files.readPackage
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/** A decoded .service package's kind, domain and source files, as iOS ServicePackagePayload. */
class ServicePackagePayload(val kind: Repository.ServiceKind, val domain: String, val manifest: JsonObject, val files: List<ZipArchiveCodec.Entry>) {
    val sourcePrefix: String get() = "services/${kind.raw}/$domain/"
}

/** Encodes and decodes .service packages (package.json plus services/<kind>/<domain>/…), as iOS ServicePackageCodec. */
object ServicePackageCodec {
    const val MAXIMUM_PACKAGE_BYTES = 4_500_000
    private const val MAXIMUM_SOURCE_BYTES = 4_000_000
    private const val MAXIMUM_FILES = 64

    class ServicePackageError(message: String) : Exception(message)

    /** Packages a Local web or API service's source folder, as iOS Repository.exportLocalService. */
    fun export(kind: Repository.ServiceKind, domain: String, root: File): ByteArray {
        if (kind != Repository.ServiceKind.Web && kind != Repository.ServiceKind.Api) throw ServicePackageError("Only Local web and API services can be shared.")
        val files = root.walkTopDown().filter { it.isFile }.map { file ->
            if (java.nio.file.Files.isSymbolicLink(file.toPath())) throw ServicePackageError("Service source contains a symbolic link.")
            ZipArchiveCodec.Entry("services/${kind.raw}/$domain/${file.relativeTo(root).invariantSeparatorsPath}", file.readBytes())
        }.sortedBy { it.path }.toList()
        return encode(kind, domain, files)
    }

    fun encode(kind: Repository.ServiceKind, domain: String, files: List<ZipArchiveCodec.Entry>): ByteArray {
        val header = buildJsonObject {
            put("version", 1)
            put("kind", kind.raw)
            put("domain", domain)
        }
        val data = zip { ZipArchiveCodec.encode(listOf(ZipArchiveCodec.Entry("package.json", header.toString().toByteArray())) + files, MAXIMUM_PACKAGE_BYTES) }
        decode(data)
        return data
    }

    fun decode(data: ByteArray): ServicePackagePayload {
        val archive = zip { ZipArchiveCodec.decode(data, MAXIMUM_PACKAGE_BYTES, MAXIMUM_SOURCE_BYTES, MAXIMUM_FILES + 1, MAXIMUM_SOURCE_BYTES + 1_000L) }
        val header = archive.firstOrNull { it.path == "package.json" }?.let { runCatching { Json.parseToJsonElement(it.data.toString(Charsets.UTF_8)) as JsonObject }.getOrNull() }
        val kind = Repository.ServiceKind.entries.firstOrNull { it.raw == header?.text("kind") }
        val domain = header?.text("domain").orEmpty()
        if ((header?.get("version") as? JsonPrimitive)?.intOrNull != 1 || (kind != Repository.ServiceKind.Web && kind != Repository.ServiceKind.Api) ||
            !DOMAIN.matches(domain) || (kind == Repository.ServiceKind.Web && '.' !in domain)
        ) throw ServicePackageError("This isn't a valid Ox service package.")
        val prefix = "services/${kind.raw}/$domain/"
        val files = archive.filter { it.path != "package.json" }
        val manifest = files.firstOrNull { it.path == prefix + "service.json" }?.let { runCatching { Json.parseToJsonElement(it.data.toString(Charsets.UTF_8)) as JsonObject }.getOrNull() }
        if (files.isEmpty() || files.size > MAXIMUM_FILES || !files.all { it.path.startsWith(prefix) && it.path.length > prefix.length } ||
            files.sumOf { it.data.size } > MAXIMUM_SOURCE_BYTES || manifest == null || files.none { it.path == prefix + "actions.js" } ||
            manifest.text("domain")?.let { it == domain } == false
        ) throw ServicePackageError("This service package has missing or invalid source files.")
        return ServicePackagePayload(kind, domain, manifest, files)
    }

    private fun <T> zip(body: () -> T): T = try {
        body()
    } catch (error: ZipArchiveError) {
        throw ServicePackageError(if (error.kind == ZipArchiveError.Kind.TooLarge) "This service package is too large." else "This isn't a valid Ox service package.")
    }

    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private val DOMAIN = Regex("^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$")
}

data class ServiceImportProposal(val payload: ServicePackagePayload, val sourceName: String)

/** Opens, reviews and installs .service packages, as iOS ServiceImportCoordinator. */
internal class ServiceImportCoordinator(private val host: () -> LocalHost, private val scope: CoroutineScope) {
    sealed interface State {
        data object Idle : State
        class Loading(val job: Job) : State
        data class Reviewing(val proposal: ServiceImportProposal) : State
        data class Saving(val proposal: ServiceImportProposal) : State
        data class Imported(val domain: String) : State
    }

    var state by mutableStateOf<State>(State.Idle)
        private set
    var errorMessage by mutableStateOf<String?>(null)
        private set
    val proposal: ServiceImportProposal? get() = when (val current = state) {
        is State.Reviewing -> current.proposal
        is State.Saving -> current.proposal
        else -> null
    }
    val isSaving: Boolean get() = state is State.Saving
    val importedDomain: String? get() = (state as? State.Imported)?.domain

    fun receive(uri: Uri, sourceName: String) {
        if (isSaving) {
            errorMessage = "Wait for the current service import to finish."
            OxLog.info("ServiceImport.rejected", "reason" to "saving", "source" to sourceName)
            return
        }
        (state as? State.Loading)?.job?.cancel()
        errorMessage = null
        state = State.Loading(scope.launch {
            try {
                val proposal = withContext(Dispatchers.IO) {
                    if (sourceName.substringAfterLast('.').lowercase() != "service") throw ServicePackageCodec.ServicePackageError(INVALID_PACKAGE)
                    val data = host().application.readPackage(uri, ServicePackageCodec.MAXIMUM_PACKAGE_BYTES) { ServicePackageCodec.ServicePackageError(it.message(INVALID_PACKAGE, "This service package is too large.")) }
                    ServiceImportProposal(ServicePackageCodec.decode(data), sourceName)
                }
                state = State.Reviewing(proposal)
                OxLog.info("ServiceImport.ready", "id" to proposal.payload.domain, "source" to sourceName)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                state = State.Idle
                errorMessage = error.message
                OxLog.error("ServiceImport.open", error, "source" to sourceName)
            }
        })
    }

    fun install(replacing: Boolean) {
        val proposal = (state as? State.Reviewing)?.proposal ?: return
        state = State.Saving(proposal)
        scope.launch {
            try {
                withContext(Dispatchers.IO) { host().serviceCatalog.importServicePackage(proposal.payload, replacing) }
                state = State.Imported(proposal.payload.domain)
                OxLog.info("ServiceImport.saved", "id" to proposal.payload.domain, "replaced" to replacing)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                state = State.Reviewing(proposal)
                errorMessage = error.message
                OxLog.error("ServiceImport.save", error, "id" to proposal.payload.domain)
            }
        }
    }

    fun dismissProposal() { if (state is State.Reviewing) state = State.Idle }
    fun dismissError() { errorMessage = null }
    fun dismissSuccess() { if (state is State.Imported) state = State.Idle }

    private companion object {
        const val INVALID_PACKAGE = "This isn't a valid Ox service package."
    }
}
