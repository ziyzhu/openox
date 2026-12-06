package ai.openox.ox.runtime.services.repository

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.RuntimeProtocols
import ai.openox.ox.runtime.repository
import java.io.File

/** Chosen Local services and skills as a repository package and its files, as iOS exportLocalPackage. */
internal fun Repository.exportLocalPackage(name: String, services: List<String>, skills: List<String>): Pair<Repository.Package, List<Pair<String, ByteArray>>> {
    materializeLocalRepository()
    val local = Repository.loadPackage(localRoot, Repository.Provenance.Local)
    val chosenServices = services.map { id ->
        val service = local.services.firstOrNull { it.runtimeID == id } ?: throw Repository.Failure("No Local service exists for $id.")
        Repository.validateService(service, localRoot)
        service
    }.sortedBy { it.rawValue }
    val chosenSkills = skills.map { skill -> skill.takeIf { it in local.skills } ?: throw Repository.Failure("No Local skill exists for $skill.") }.sorted()
    val pkg = Repository.Package(RuntimeProtocols.repository.last(), name, null, chosenServices, chosenSkills)
    val files = mutableListOf("repository.json" to pkg.json().toByteArray())
    (chosenServices.map { it.path } + chosenSkills.map { "skills/$it" }).forEach { path ->
        val base = File(localRoot, path)
        if (!base.isDirectory) throw Repository.Failure("Local source is unavailable: $path")
        base.walkTopDown().onEnter { it == base || !it.name.startsWith(".") }.filter { !it.name.startsWith(".") }.forEach { file ->
            if (java.nio.file.Files.isSymbolicLink(file.toPath())) throw Repository.Failure("Local source contains a symbolic link: $path")
            if (file.isFile) files += "$path/${file.relativeTo(base).invariantSeparatorsPath}" to file.readBytes()
        }
    }
    OxLog.info("repository.export.package", "services" to chosenServices.size, "skills" to chosenSkills.size, "files" to files.size)
    return pkg to files.sortedBy { it.first }
}
