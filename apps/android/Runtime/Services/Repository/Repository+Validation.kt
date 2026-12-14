package ai.openox.ox.runtime.services.repository

import java.io.File
import java.security.MessageDigest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

fun Repository.Companion.writePackage(pkg: Repository.Package, root: File) = atomicWrite(File(root, "repository.json"), pkg.json())

/** Checks one service directory's manifest identity, required files and size, as iOS validateService. */
fun Repository.Companion.validateService(service: Repository.ServiceID, root: File) {
    val serviceRoot = File(root, service.path)
    if (!serviceRoot.canonicalPath.startsWith(root.canonicalPath + File.separator)) throw Repository.Failure("Service path escapes the repository")
    val manifest = File(serviceRoot, "service.json")
    if (!manifest.exists() && File(serviceRoot, "manifest.json").exists()) throw Repository.Failure("Service ${service.rawValue} uses the unsupported manifest.json. Rename it to service.json.")
    validateRegularFile(manifest, 512_000)
    val fields = runCatching { Json.parseToJsonElement(manifest.readText()) as JsonObject }.getOrNull()
    val identity = (fields?.get(if (service.kind == Repository.ServiceKind.Mcp) "id" else "domain") as? JsonPrimitive)?.contentOrNull
    if (identity != service.runtimeID) throw Repository.Failure("Manifest identity mismatch for ${service.rawValue}")
    if (service.kind == Repository.ServiceKind.Web || service.kind == Repository.ServiceKind.Api) validateRegularFile(File(serviceRoot, "actions.js"), 1_000_000)
    var total = 0L
    serviceRoot.walkTopDown().onEnter { !it.name.startsWith(".") || it == serviceRoot }.forEach { file ->
        if (java.nio.file.Files.isSymbolicLink(file.toPath())) throw Repository.Failure("Symbolic links are not supported")
        if (file.isFile) total += file.length()
        if (total > 4_000_000) throw Repository.Failure("Service ${service.rawValue} is too large")
    }
}

fun Repository.Companion.validateRegularFile(file: File, maximumSize: Long) {
    if (java.nio.file.Files.isSymbolicLink(file.toPath()) || !file.isFile || file.length() > maximumSize) throw Repository.Failure("Invalid file ${file.name}")
}

/** SHA-256 over every file path and its bytes under [paths], as iOS contentHash. */
fun Repository.Companion.contentHash(root: File, paths: List<String>): String {
    val digest = MessageDigest.getInstance("SHA-256")
    paths.sorted().forEach { path ->
        val base = File(root, path)
        base.walkTopDown().filter { it.isFile && !java.nio.file.Files.isSymbolicLink(it.toPath()) }
            .map { "$path/${it.relativeTo(base).invariantSeparatorsPath}" to it }.sortedBy { it.first }
            .forEach { (name, file) ->
                digest.update(name.toByteArray())
                digest.update(file.readBytes())
            }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}
