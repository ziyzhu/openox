package ai.openox.ox.runtime.files

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.fs namespace, as iOS OxFileSystem, with each function's shared filesystem operation. */
object OxFileSystem : OxFunction("fs", listOf(
    "ox.fs.stat", "ox.fs.ls", "ox.fs.read", "ox.fs.attach", "ox.fs.write", "ox.fs.edit", "ox.fs.mkdir", "ox.fs.rm", "ox.fs.move", "ox.fs.copy", "ox.fs.find", "ox.fs.grep",
)) {
    val operations = mapOf(
        "ox.fs.stat" to "stat", "ox.fs.ls" to "list", "ox.fs.read" to "read", "ox.fs.write" to "write", "ox.fs.edit" to "edit",
        "ox.fs.mkdir" to "mkdir", "ox.fs.rm" to "rm", "ox.fs.move" to "move", "ox.fs.copy" to "copy", "ox.fs.find" to "glob", "ox.fs.grep" to "grep",
    )
}
