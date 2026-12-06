package ai.openox.ox.runtime.services.repository

import ai.openox.ox.runtime.files.ZipArchiveCodec
import ai.openox.ox.runtime.files.ZipArchiveError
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
