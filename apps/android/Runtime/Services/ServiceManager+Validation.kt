package ai.openox.ox.runtime.services

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.RuntimeProtocols
import ai.openox.ox.runtime.repository
import ai.openox.ox.runtime.services.repository.Repository
import ai.openox.ox.runtime.vm.OxFunctionError
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

suspend fun Services.validateService(domain: String): JsonObject = withContext(Dispatchers.IO) {
    val clean = domain.trim().removePrefix("web:").lowercase()
    val directory = File(File(repository.localRoot, "web"), clean)
    if (!Services.SAFE_DOMAIN.matches(clean) || !File(directory, Services.MANIFEST).isFile) {
        throw OxFunctionError("service_not_found", "No Local draft exists at repositories/local/web/$clean/service.json")
    }
    validateServiceSource(directory, clean)
    if (clean !in registeredServices(repository.localRoot)) {
        throw OxFunctionError("invalid_service", "Register \"web:$clean\" in repositories/local/repository.json so the service can be selected")
    }
    OxLog.info("ServiceManager.validate.passed", "domain" to clean)
    buildJsonObject {
        put("domain", clean)
        put("valid", true)
    }
}

private suspend fun Services.validateServiceSource(directory: File, domain: String) {
    entry(directory, Repository.LOCAL_ID, domain, validate = true).error?.let { throw OxFunctionError("invalid_service", it) }
}

private fun registeredServices(root: File): List<String> {
    val listed = runCatching { Json.parseToJsonElement(File(root, "repository.json").readText()) }.getOrNull() as? JsonObject
    val version = (listed?.get("version") as? JsonPrimitive)?.intOrNull
    if (listed != null && version !in RuntimeProtocols.repository) {
        OxLog.warning("services.repository.unsupported", "root" to root.name, "message" to RuntimeProtocols.unsupported("repository.json", version ?: "missing", RuntimeProtocols.repository))
        return emptyList()
    }
    return (listed?.get("services") as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        .filter { it.startsWith("web:") }.map { it.removePrefix("web:") }.filter { Services.SAFE_DOMAIN.matches(it) }.distinct()
}
