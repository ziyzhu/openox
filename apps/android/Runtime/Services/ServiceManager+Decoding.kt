package ai.openox.ox.runtime.services

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal suspend fun Services.entry(directory: File, repository: String, domain: String, validate: Boolean, provenance: String = "local"): ServiceEntry {
    val path = "repositories/$repository/web/$domain/${Services.MANIFEST}"
    val manifest = runCatching { Json.parseToJsonElement(File(directory, Services.MANIFEST).readText()) }.getOrNull() as? JsonObject
        ?: return ServiceEntry(domain, repository, null, path, "service.json is missing or is not a JSON object")
    val source = runCatching { File(directory, Services.ACTIONS).readText() }.getOrNull() ?: return ServiceEntry(domain, repository, null, path, "actions.js is missing")
    if (source.length > Services.MAX_SOURCE_CHARS) return ServiceEntry(domain, repository, null, path, "actions.js exceeds ${Services.MAX_SOURCE_CHARS} characters")
    val localized = ServiceManifest.localized(manifest, locale())
    val named = preferences.names[domain]?.let { JsonObject(localized + ("name" to JsonPrimitive(it))) } ?: localized
    val definition = ServiceDefinition(domain, named, source, repository, provenance)
    val problems = if (validate) verdicts.getOrPut("${manifest.hashCode()}:${definition.revision}") { check(manifest, source) } else emptyList()
    val mismatch = manifest.string("domain")?.takeIf { it != domain }?.let { "manifest domain $it does not match its directory $domain" }
    val error = (listOfNotNull(mismatch) + problems).joinToString("; ").ifEmpty { null }
    return ServiceEntry(domain, repository, definition.takeIf { error == null }, path, error)
}

internal suspend fun Services.check(manifest: JsonObject, source: String): List<String> = ServiceSourceValidation.validateInstaller(source, manifest, validator())
