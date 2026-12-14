package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.services.repository.IOSCatalogManifest
import ai.openox.ox.runtime.services.repository.Repository
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

object NativeServiceCatalog {
    fun definitions(files: Map<String, Repository.ActiveSource>, locale: String?): List<NativeServiceOperations.Service> {
        val definitions = files.mapNotNull { (id, source) ->
            val fields = runCatching { Json.parseToJsonElement(File(source.root, "service.json").readText()) as JsonObject }
                .onFailure { OxLog.error("ServiceManager.listIOSServices.decode", it, "id" to id) }.getOrNull() ?: return@mapNotNull null
            val manifest = IOSCatalogManifest.decode(fields)?.takeIf { it.domain == id && it.isValid } ?: run {
                OxLog.error("ServiceManager.listIOSServices.invalid", "id" to id)
                return@mapNotNull null
            }
            NativeServiceOperations.Service(id, manifest.localized(locale).jsonValue)
        }
        OxLog.info("ServiceManager.listIOSServices", "count" to definitions.size)
        return definitions
    }
}
